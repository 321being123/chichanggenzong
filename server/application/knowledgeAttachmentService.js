// ========== 知识库受控图片附件应用服务（2026-12-05） ==========
// 契约：docs/Markdown编辑器整体优化与重构研发方案_20261205.md §6.1–§6.2。
// 职责：ImageProcessingGate 有界背压、sharp WebP 压缩与 EXIF 剥离、同主体 SHA-256 去重、
// 原子落盘、实时权限裁决（先判权限再判 ETag 304）、以及事务提交后的孤儿物理文件清理。
// 注意：本模块属于 application 层（allowSql: false, allowNetwork: false），SQL 统一经仓储，外网统一经 knowledgeSource。
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool, DATA_DIR } = require('../db');
const txControl = require('../repositories/transactionControl');
const attachmentRepo = require('../repositories/knowledgeAttachmentRepository');
const knowledgeSource = require('../services/knowledgeSource');

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;          // 单张接收与落盘上限 5 MiB
const MAX_RECEIVED_PIXELS = 25_000_000;            // 2500 万像素上限
const MAX_EDGE = 1600;                             // 静态图压缩长边上限
const ALLOWED_INPUT_FORMATS = ['jpeg', 'png', 'webp', 'gif'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

// ---------- 三重有界背压队列（活跃并发 + 等待长度 + 在途总字节 + 排队超时） ----------
class ImageProcessingGate {
  constructor(options = {}) {
    this.maxActive = Math.max(1, Number(options.maxActive || process.env.KS_IMAGE_MAX_ACTIVE || 2));
    this.maxQueued = Math.max(0, Number(options.maxQueued != null ? options.maxQueued : (process.env.KS_IMAGE_MAX_QUEUED || 6)));
    this.maxInflightBytes = Math.max(1024, Number(options.maxInflightBytes || process.env.KS_IMAGE_MAX_INFLIGHT_BYTES || (24 * 1024 * 1024)));
    this.queueTimeoutMs = Math.max(50, Number(options.queueTimeoutMs || process.env.KS_IMAGE_QUEUE_TIMEOUT_MS || 8000));
    this.activeCount = 0;
    this.inflightBytes = 0;
    this.queue = [];
  }

  stats() {
    return {
      activeCount: this.activeCount,
      queuedCount: this.queue.length,
      inflightBytes: this.inflightBytes,
      maxActive: this.maxActive,
      maxQueued: this.maxQueued,
      maxInflightBytes: this.maxInflightBytes,
    };
  }

  run(byteSize, taskFn) {
    const bytes = Math.max(0, Number(byteSize) || 0);
    if (this.inflightBytes + bytes > this.maxInflightBytes) {
      return Promise.reject(createError(429, '图片处理队列繁忙，请稍后点击重试', 'IMAGE_QUEUE_BUSY'));
    }
    if (this.activeCount >= this.maxActive && this.queue.length >= this.maxQueued) {
      return Promise.reject(createError(429, '图片处理队列繁忙，请稍后点击重试', 'IMAGE_QUEUE_BUSY'));
    }

    this.inflightBytes += bytes;

    if (this.activeCount < this.maxActive) {
      return this._execute(bytes, taskFn);
    }

    return new Promise((resolve, reject) => {
      const entry = {
        bytes,
        taskFn,
        resolve,
        reject,
        settled: false,
        timer: null,
      };
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
        this.inflightBytes = Math.max(0, this.inflightBytes - bytes);
        reject(createError(429, '图片处理队列繁忙，请稍后点击重试', 'IMAGE_QUEUE_BUSY'));
      }, this.queueTimeoutMs);
      if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
      this.queue.push(entry);
    });
  }

  async _execute(bytes, taskFn) {
    this.activeCount += 1;
    try {
      return await taskFn();
    } finally {
      this.activeCount -= 1;
      this.inflightBytes = Math.max(0, this.inflightBytes - bytes);
      this._pump();
    }
  }

  _pump() {
    while (this.activeCount < this.maxActive && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next || next.settled) continue;
      next.settled = true;
      if (next.timer) clearTimeout(next.timer);
      this._execute(next.bytes, next.taskFn).then(next.resolve, next.reject);
    }
  }
}

const defaultImageGate = new ImageProcessingGate();

// ---------- 物理目录与安全存储键 ----------
function uploadDir() {
  return process.env.KNOWLEDGE_UPLOAD_DIR || path.join(DATA_DIR, 'knowledge-uploads');
}

function ensureUploadDir() {
  const dir = uploadDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safeStorageKey(key) {
  const s = String(key || '');
  if (!/^[a-f0-9]{32}\.(webp|gif|png|jpg)$/.test(s)) {
    throw createError(404, '附件不存在或无权访问');
  }
  return s;
}

function resolveAttachmentFilePath(storageKey) {
  const safe = safeStorageKey(storageKey);
  const dir = path.resolve(uploadDir());
  const full = path.resolve(dir, safe);
  if (!full.startsWith(dir + path.sep)) {
    throw createError(404, '附件不存在或无权访问');
  }
  return full;
}

// ---------- sharp 图像校验与压缩（防 SVG / 超大像素 / EXIF 泄漏） ----------
let sharpLib = null;
function getSharp() {
  if (sharpLib) return sharpLib;
  try { sharpLib = require('sharp'); } catch (e) { sharpLib = null; }
  if (!sharpLib) {
    throw createError(503, '服务器暂不可处理图片，请稍后重试');
  }
  return sharpLib;
}

function looksLikeSvg(buffer) {
  const head = buffer.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  return head.startsWith('<svg') || (head.startsWith('<?xml') && head.indexOf('<svg') >= 0);
}

async function encodeKnowledgeImage(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw createError(400, '图片内容为空');
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw createError(413, '单张图片不能超过 5MB');
  }
  if (looksLikeSvg(buffer)) {
    throw createError(400, '禁止上传 SVG 图片');
  }

  const sharpFn = getSharp();
  let meta;
  try {
    meta = await sharpFn(buffer, { failOn: 'error', animated: true }).metadata();
  } catch (e) {
    throw createError(400, '图片无法识别，请上传 PNG/JPEG/WebP/GIF 图片');
  }

  const fmt = String(meta.format || '').toLowerCase();
  if (ALLOWED_INPUT_FORMATS.indexOf(fmt) < 0) {
    throw createError(400, '仅支持 PNG/JPEG/WebP/GIF 图片，禁止上传 SVG 或非图像文件');
  }

  const pageHeight = meta.pageHeight || meta.height || 0;
  const width = meta.width || 0;
  const height = pageHeight || meta.height || 0;
  if (width <= 0 || height <= 0) {
    throw createError(400, '图片尺寸无效');
  }
  if (width * height > MAX_RECEIVED_PIXELS) {
    throw createError(400, '图片像素超过 2500 万上限，请裁剪后重试');
  }

  // 动态 GIF 且本身 <= 5MB 时保留为 image/gif，避免丢帧；其余静态图一律转长边 <=1600px WebP（自动剥离 EXIF）
  if (fmt === 'gif' && meta.pages && meta.pages > 1) {
    return {
      buffer,
      mimeType: 'image/gif',
      ext: 'gif',
      width,
      height,
      byteSize: buffer.length,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    };
  }

  const out = await sharpFn(buffer, { failOn: 'error' })
    .rotate()
    .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer({ resolveWithObject: true });

  if (out.info.size > MAX_UPLOAD_BYTES) {
    throw createError(413, '压缩后图片仍超过 5MB 上限');
  }

  return {
    buffer: out.data,
    mimeType: 'image/webp',
    ext: 'webp',
    width: out.info.width || width,
    height: out.info.height || height,
    byteSize: out.info.size,
    sha256: crypto.createHash('sha256').update(out.data).digest('hex'),
  };
}

function writeFileAtomically(filePath, buffer) {
  ensureUploadDir();
  const tmpPath = filePath + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmpPath, buffer, { mode: 0o640 });
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw e;
  }
}

function formatAttachmentResponse(row, reused) {
  return {
    attachment_id: row.attachment_id,
    url: '/api/knowledge/attachments/' + row.attachment_id,
    mime_type: row.mime_type,
    byte_size: row.byte_size,
    width: row.width,
    height: row.height,
    sha256: row.sha256,
    reused: !!reused,
  };
}

async function storeImageBuffer(params, options = {}) {
  const gate = options.gate || defaultImageGate;
  const uploaderSubjectId = String(params.uploaderSubjectId || '').trim().toLowerCase();
  const uploaderUsername = String(params.uploaderUsername || '').trim();
  if (!UUID_RE.test(uploaderSubjectId) || !uploaderUsername) {
    throw createError(401, '登录状态已失效');
  }
  const rawBuffer = params.buffer;
  if (!Buffer.isBuffer(rawBuffer) || !rawBuffer.length) {
    throw createError(400, '图片内容为空');
  }
  if (rawBuffer.length > MAX_UPLOAD_BYTES) {
    throw createError(413, '单张图片不能超过 5MB');
  }

  const encoded = await gate.run(rawBuffer.length, () => encodeKnowledgeImage(rawBuffer));

  // 同主体 + 同 sha256 幂等复用已有有效记录与磁盘文件
  const existing = await attachmentRepo.findBySubjectAndSha({
    uploaderSubjectId,
    sha256: encoded.sha256,
  });
  if (existing) {
    const existingPath = resolveAttachmentFilePath(existing.storage_key);
    if (!fs.existsSync(existingPath)) {
      writeFileAtomically(existingPath, encoded.buffer);
    }
    await attachmentRepo.touchOrphanedAt({ attachmentId: existing.attachment_id });
    return formatAttachmentResponse(existing, true);
  }

  const attachmentId = crypto.randomUUID();
  const storageKey = crypto.randomBytes(16).toString('hex') + '.' + encoded.ext;
  const targetPath = resolveAttachmentFilePath(storageKey);
  writeFileAtomically(targetPath, encoded.buffer);

  try {
    const inserted = await attachmentRepo.insertAttachment({
      attachmentId,
      uploaderSubjectId,
      uploaderUsername,
      storageKey,
      originalName: String(params.originalName || '').slice(0, 200),
      mimeType: encoded.mimeType,
      byteSize: encoded.byteSize,
      width: encoded.width,
      height: encoded.height,
      sha256: encoded.sha256,
      sourceKind: params.sourceKind || 'upload',
    });
    return formatAttachmentResponse(inserted, false);
  } catch (e) {
    // 清理未登记物理文件；若为同主体同 sha256 并发唯一冲突（23505），复用已落库行
    try { fs.unlinkSync(targetPath); } catch (_) {}
    if (e && e.code === '23505') {
      const raced = await attachmentRepo.findBySubjectAndSha({
        uploaderSubjectId,
        sha256: encoded.sha256,
      });
      if (raced) return formatAttachmentResponse(raced, true);
    }
    throw e;
  }
}

async function storeRemoteImage(params, options = {}) {
  const rawUrl = String(params.url || '').trim();
  if (!rawUrl || rawUrl.length > 2048) {
    throw createError(400, '图片链接无效');
  }
  const resolveSafeTarget = options.resolveSafeTarget;
  const createPinnedDispatcher = options.createPinnedDispatcher;
  if (typeof resolveSafeTarget !== 'function' || typeof createPinnedDispatcher !== 'function') {
    throw createError(500, '缺少公网安全校验器');
  }

  const target = await resolveSafeTarget(rawUrl);
  if (!target) {
    throw createError(400, '图片链接不合法或目标不可访问');
  }
  const pinnedDispatcher = createPinnedDispatcher(target);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Number(options.timeoutMs || 10000));
  if (timer && typeof timer.unref === 'function') timer.unref();

  try {
    const fetched = await knowledgeSource.fetchImageBuffer(rawUrl, {
      dispatcher: pinnedDispatcher,
      signal: ctrl.signal,
      maxBytes: MAX_UPLOAD_BYTES,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; KnowledgeImageFetcher/1.0)',
        'Accept': 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5',
      },
    });
    if (!fetched.ok) {
      if (fetched.status === 413) throw createError(413, '外链图片超过 5MB 上限');
      if (fetched.status === 415) throw createError(400, '外链资源不是允许的图片格式');
      throw createError(422, '无法拉取该外链图片');
    }
    return await storeImageBuffer({
      buffer: fetched.buffer,
      originalName: path.basename(target.url.pathname || 'remote-image').slice(0, 120),
      uploaderSubjectId: params.uploaderSubjectId,
      uploaderUsername: params.uploaderUsername,
      sourceKind: params.sourceKind || 'paste_remote',
    }, options);
  } finally {
    clearTimeout(timer);
    await pinnedDispatcher.close().catch(() => {});
  }
}

// 实时回源权限裁决（RFC 9111）：先判权限，通过后再由路由比对 If-None-Match 返回 304
async function readAttachmentForRequest(params) {
  const attachmentId = String(params.attachmentId || '').trim().toLowerCase();
  if (!UUID_RE.test(attachmentId)) {
    throw createError(404, '附件不存在或无权访问');
  }
  const row = await attachmentRepo.findByIdWithVisibility({ attachmentId });
  if (!row) {
    throw createError(404, '附件不存在或无权访问');
  }

  const viewerSubjectId = params.viewerSubjectId ? String(params.viewerSubjectId).trim().toLowerCase() : null;
  const isOwner = !!viewerSubjectId && viewerSubjectId === String(row.uploader_subject_id || '').toLowerCase();
  const canModerate = params.canModerate === true;
  const isPublished = row.has_published_ref === true;

  if (!isPublished && !isOwner && !canModerate) {
    throw createError(404, '附件不存在或无权访问');
  }

  const filePath = resolveAttachmentFilePath(row.storage_key);
  if (!fs.existsSync(filePath)) {
    throw createError(404, '附件文件已失效');
  }

  return {
    attachmentId: row.attachment_id,
    filePath,
    mimeType: row.mime_type || 'image/webp',
    byteSize: row.byte_size,
    etag: '"' + row.sha256 + '"',
    isPublished,
  };
}

// 48h 孤儿清理：短事务内行锁删除数据库行并提交，提交成功后再删磁盘文件
async function cleanupOrphanKnowledgeAttachments(options = {}) {
  const graceHours = options.graceHours != null ? Number(options.graceHours) : 48;
  const batchSize = options.batchSize != null ? Number(options.batchSize) : 100;
  const maxBatches = Math.min(Math.max(parseInt(options.maxBatches, 10) || 20, 1), 200);
  let deletedRows = 0;
  let deletedFiles = 0;

  for (let b = 0; b < maxBatches; b++) {
    const client = await pool.connect();
    let claimed = [];
    try {
      await txControl.begin(client);
      claimed = await attachmentRepo.claimAndDeleteExpiredOrphans({ graceHours, batchSize }, client);
      await txControl.commit(client);
    } catch (e) {
      await txControl.rollback(client).catch(() => {});
      throw e;
    } finally {
      client.release();
    }

    if (!claimed.length) break;
    deletedRows += claimed.length;
    for (const item of claimed) {
      try {
        const fp = resolveAttachmentFilePath(item.storage_key);
        if (fs.existsSync(fp)) {
          fs.unlinkSync(fp);
          deletedFiles += 1;
        }
      } catch (_) {
        // 文件已不存在或键异常时忽略，不回滚已提交的数据库清理
      }
    }
    if (claimed.length < batchSize) break;
  }

  return { deletedRows, deletedFiles };
}

module.exports = {
  MAX_UPLOAD_BYTES,
  MAX_RECEIVED_PIXELS,
  MAX_EDGE,
  ImageProcessingGate,
  defaultImageGate,
  uploadDir,
  safeStorageKey,
  resolveAttachmentFilePath,
  encodeKnowledgeImage,
  storeImageBuffer,
  storeRemoteImage,
  readAttachmentForRequest,
  cleanupOrphanKnowledgeAttachments,
};
