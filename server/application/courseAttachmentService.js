// ========== 在线课程受控图片附件应用服务（2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §4.2、§4.3、§6.2。
// 职责（application 层，0 SQL / 0 网络）：
// 1) 上传前置准入闸门（位于 multer.memoryStorage 之前，校验 Content-Length <= 2.5MiB、全局在途 <= 6 路）
// 2) 双路 sharp 信号量转码：长边 <= 1600px WebP 质量 78（超 800KB 降质至 62，硬上限 <= 1MiB），
//    严格拒绝 SVG、HTML、动态图与伪造头，剥离 EXIF，原图绝不落盘，.part 原子写入
// 3) 实时权限裁决（先判权限、后比对 ETag 304），6 项统一裁决纯函数同源覆盖正文/评语/草稿/互看
// 4) 两阶段可重试垃圾回收（active -> pending_delete -> unlink -> deleted，删盘失败保留重试计数与错误）
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool, DATA_DIR } = require('../db');
const txControl = require('../repositories/transactionControl');
const attachmentRepo = require('../repositories/courseAttachmentRepository');
const courseRepo = require('../repositories/courseRepository');
const rules = require('../domain/courseRules');

const MAX_CONTENT_LENGTH_BYTES = 2.5 * 1024 * 1024;   // 上传请求体硬上限 2.5 MiB
const MAX_OUTPUT_WEBP_BYTES = 1 * 1024 * 1024;        // 转码落盘硬上限 1 MiB
const RECOMPRESS_THRESHOLD_BYTES = 800 * 1024;        // 超 800KB 降质至 62
const MAX_RECEIVED_PIXELS = 25_000_000;
const MAX_EDGE = 1600;
const ALLOWED_STATIC_FORMATS = ['jpeg', 'png', 'webp', 'gif'];

const MAX_INFLIGHT_COURSE_UPLOADS = Math.max(1, Number(process.env.MAX_INFLIGHT_COURSE_UPLOADS || 6));
const MAX_CONCURRENT_COURSE_IMAGE_ENCODE = Math.max(1, Number(process.env.MAX_CONCURRENT_COURSE_IMAGE_ENCODE || 2));

function createError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

// ---------- 1. 上传前置准入闸门（multer 之前执行，零内存分配拒绝第 7 路并发与超限包） ----------
function createUploadAdmissionController(options = {}) {
  const maxInflight = Math.max(1, Number(options.maxInflight || MAX_INFLIGHT_COURSE_UPLOADS));
  const maxContentLength = Math.max(1024, Number(options.maxContentLength || MAX_CONTENT_LENGTH_BYTES));
  let inflight = 0;

  function stats() {
    return { inflight, maxInflight, maxContentLength };
  }

  function middleware(req, res, next) {
    const rawLen = req.headers && req.headers['content-length'];
    const contentLength = Number(rawLen);
    if (rawLen === undefined || rawLen === '' || !Number.isFinite(contentLength) || contentLength <= 0) {
      return res.status(411).json({ code: 'content_length_required', error: '上传请求缺少有效的 Content-Length' });
    }
    if (contentLength > maxContentLength) {
      return res.status(413).json({ code: 'payload_too_large', error: '单张图片请求不能超过 2.5MB，请压缩后重试' });
    }
    if (inflight >= maxInflight) {
      return res.status(429).json({ code: 'upload_busy', error: '当前上传人数较多，请稍后重试' });
    }

    inflight += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inflight = Math.max(0, inflight - 1);
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  }

  return { middleware, stats };
}

const defaultAdmissionController = createUploadAdmissionController();

// ---------- 2. 双路 sharp 并发信号量 ----------
class EncodeSemaphore {
  constructor(maxConcurrent = MAX_CONCURRENT_COURSE_IMAGE_ENCODE) {
    this.maxConcurrent = Math.max(1, Number(maxConcurrent) || 2);
    this.active = 0;
    this.waiters = [];
  }

  run(taskFn) {
    return new Promise((resolve, reject) => {
      const exec = async () => {
        this.active += 1;
        try {
          resolve(await taskFn());
        } catch (err) {
          reject(err);
        } finally {
          this.active -= 1;
          if (this.waiters.length > 0) {
            const next = this.waiters.shift();
            next();
          }
        }
      };
      if (this.active < this.maxConcurrent) {
        exec();
      } else {
        this.waiters.push(exec);
      }
    });
  }
}

const defaultEncodeSemaphore = new EncodeSemaphore();

// ---------- 3. 目录与原子写盘 ----------
function uploadDir() {
  return process.env.COURSE_UPLOAD_DIR || path.join(DATA_DIR, 'course-uploads');
}

function ensureUploadDir() {
  const dir = uploadDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safeStorageKey(key) {
  const s = String(key || '');
  if (!/^[a-f0-9]{32}\.webp$/.test(s)) {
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

function writeFileAtomically(filePath, buffer) {
  ensureUploadDir();
  const partPath = filePath + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.part';
  try {
    fs.writeFileSync(partPath, buffer, { mode: 0o640 });
    fs.renameSync(partPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(partPath); } catch (_) {}
    throw err;
  }
}

let sharpLib = null;
function getSharp() {
  if (sharpLib) return sharpLib;
  try { sharpLib = require('sharp'); } catch (_) { sharpLib = null; }
  if (!sharpLib) throw createError(503, '服务器暂不可处理图片，请稍后重试');
  return sharpLib;
}

function looksLikeForbiddenMarkup(buffer) {
  const head = buffer.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<script')) {
    return true;
  }
  if (head.startsWith('<?xml') && (head.includes('<svg') || head.includes('<html'))) {
    return true;
  }
  return false;
}

async function encodeCourseImage(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw createError(400, '图片内容为空');
  }
  if (buffer.length > MAX_CONTENT_LENGTH_BYTES) {
    throw createError(413, '单张图片不能超过 2.5MB');
  }
  if (looksLikeForbiddenMarkup(buffer)) {
    throw createError(400, '禁止上传 SVG 或 HTML 文件');
  }

  const sharpFn = getSharp();
  let meta;
  try {
    meta = await sharpFn(buffer, { failOn: 'error', animated: true }).metadata();
  } catch (_) {
    throw createError(400, '图片无法识别或文件头伪造，请上传有效的 PNG/JPEG/WebP 静态图片');
  }

  const fmt = String(meta.format || '').toLowerCase();
  if (ALLOWED_STATIC_FORMATS.indexOf(fmt) < 0) {
    throw createError(400, '仅支持静态 PNG/JPEG/WebP 图片，禁止上传 SVG 或非图像文件');
  }
  // 课程作业严格拒绝动态图（GIF/WebP 多帧），控制带宽与内存
  if (meta.pages && meta.pages > 1) {
    throw createError(400, '课程图片不支持动态图，请上传静态截图');
  }

  const width = meta.width || 0;
  const height = meta.pageHeight || meta.height || 0;
  if (width <= 0 || height <= 0) {
    throw createError(400, '图片尺寸无效');
  }
  if (width * height > MAX_RECEIVED_PIXELS) {
    throw createError(400, '图片像素超过 2500 万上限，请裁剪后重试');
  }

  let out = await sharpFn(buffer, { failOn: 'error' })
    .rotate()
    .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 78 })
    .toBuffer({ resolveWithObject: true });

  if (out.info.size > RECOMPRESS_THRESHOLD_BYTES) {
    out = await sharpFn(buffer, { failOn: 'error' })
      .rotate()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 62 })
      .toBuffer({ resolveWithObject: true });
  }

  if (out.info.size > MAX_OUTPUT_WEBP_BYTES) {
    throw createError(413, '压缩后图片仍超过 1MB 上限，请降低分辨率后重试');
  }

  return {
    buffer: out.data,
    byteSize: out.info.size,
    width: out.info.width || width,
    height: out.info.height || height,
    sha256: crypto.createHash('sha256').update(out.data).digest('hex'),
  };
}

async function saveCourseAttachment({ actor, buffer }, options = {}) {
  const uploaderSubjectId = rules.actorSubjectId(actor);
  if (!uploaderSubjectId) {
    throw createError(401, '登录状态已失效');
  }
  const semaphore = options.semaphore || defaultEncodeSemaphore;
  const encodeFn = options.encodeFn || encodeCourseImage;
  const encoded = await semaphore.run(() => encodeFn(buffer));

  const storageKey = crypto.randomBytes(16).toString('hex') + '.webp';
  const filePath = resolveAttachmentFilePath(storageKey);
  writeFileAtomically(filePath, encoded.buffer);

  try {
    const row = await attachmentRepo.insertAttachment({
      uploaderSubjectId,
      storageKey,
      sha256: encoded.sha256,
      byteSize: encoded.byteSize,
      width: encoded.width,
      height: encoded.height,
    });
    return {
      id: row.id,
      url: '/api/courses/attachments/' + row.id,
      mimeType: 'image/webp',
      byteSize: row.byte_size,
      width: row.width,
      height: row.height,
      sha256: row.sha256,
    };
  } catch (err) {
    try { fs.unlinkSync(filePath); } catch (_) {}
    throw err;
  }
}

// ---------- 4. 附件引用校验与同步（在调用方业务事务内执行） ----------
// 校验逻辑：
// 1) 对当前 Markdown 中提取的全部附件 ID 加行锁（FOR UPDATE），防止与后台回收并发；
// 2) 每个附件必须存在且 status === 'active'；
// 3) 每个附件必须满足：当前操作者本人上传，或已合法绑定在当前作用域（如编辑他人讲义、追加评语勘误时复用旧图）。
async function validateAndLockAttachmentsForMarkdown(client, params) {
  const { actor, markdown, courseId = null, lessonId = null, homeworkId = null } = params;
  const ids = rules.extractCourseAttachmentIds(markdown);
  if (!ids.length) return [];

  const lockedRows = await attachmentRepo.lockAttachmentsByIds(ids, client);
  const byId = new Map(lockedRows.map((r) => [r.id, r]));
  const sub = rules.actorSubjectId(actor);
  const alreadyBound = await attachmentRepo.listAttachmentIdsBoundToScope(
    { attachmentIds: ids, courseId, lessonId, homeworkId },
    client
  );

  for (const id of ids) {
    const row = byId.get(id);
    if (!row || row.status !== 'active') {
      throw createError(409, `附件 #${id} 已失效或不可用，请重新上传后再保存`, 'attachment_unavailable');
    }
    const isUploader = sub && String(row.uploader_subject_id || '').toLowerCase() === sub;
    if (!isUploader && !alreadyBound.has(id)) {
      throw createError(403, `无权引用附件 #${id}`, 'attachment_forbidden');
    }
  }
  return ids;
}

async function syncMutableMarkdownRefs(client, params) {
  const ids = await validateAndLockAttachmentsForMarkdown(client, params);
  await attachmentRepo.syncMutableRefs({
    refKind: params.refKind,
    refId: params.refId,
    courseId: params.courseId,
    lessonId: params.lessonId || null,
    homeworkId: params.homeworkId || null,
    attachmentIds: ids,
  }, client);
  return ids;
}

async function bindPermanentMarkdownRefs(client, params) {
  const ids = await validateAndLockAttachmentsForMarkdown(client, params);
  await attachmentRepo.insertPermanentRefs({
    refKind: params.refKind,
    refId: params.refId,
    courseId: params.courseId,
    lessonId: params.lessonId || null,
    homeworkId: params.homeworkId || null,
    attachmentIds: ids,
  }, client);
  return ids;
}

// ---------- 5. 实时权限裁决（先鉴权、后由路由比对 ETag 304） ----------
async function readAttachmentForRequest({ actor, attachmentId }) {
  const id = String(attachmentId || '').trim();
  if (!/^\d{1,18}$/.test(id)) {
    throw createError(404, '附件不存在或无权访问');
  }
  const att = await attachmentRepo.findById(id);
  if (!att || att.status !== 'active') {
    throw createError(404, '附件不存在或无权访问');
  }

  const refs = await attachmentRepo.listAttachmentRefsWithContext(id);
  const viewerSub = rules.actorSubjectId(actor);
  const isUploader = !!viewerSub && viewerSub === String(att.uploader_subject_id || '').toLowerCase();

  let allowed = false;

  if (!refs.length) {
    // 刚上传尚未绑定到任何草稿/正式记录的图片：仅上传者本人可读（方便编辑期预览）
    allowed = isUploader;
  } else {
    // 加载查看者的会员状态与相关课程的实时人员/白名单上下文
    const courseIds = Array.from(new Set(refs.map((r) => r.course_id).filter(Boolean)));
    const accessMap = await courseRepo.loadViewerCourseAccessMap(actor, courseIds);

    for (const ref of refs) {
      const course = ref.course_id
        ? { id: ref.course_id, status: ref.course_status, access_level: ref.course_access_level }
        : null;
      const lesson = ref.lesson_id
        ? {
            id: ref.lesson_id,
            course_id: ref.course_id,
            status: ref.lesson_status,
            is_free_preview: ref.lesson_is_free_preview,
            assignment_mode: ref.lesson_assignment_mode,
            submission_state: ref.lesson_submission_state,
            allow_revision_after_close: ref.lesson_allow_revision_after_close,
            peer_share_state: ref.lesson_peer_share_state,
          }
        : null;
      const hw = ref.homework_id
        ? {
            id: ref.homework_id,
            student_subject_id: ref.hw_student_subject_id,
            status: ref.hw_status,
            last_allocated_attempt_no: ref.hw_last_allocated_attempt_no,
            latest_passed_attempt_no: ref.hw_latest_passed_attempt_no,
            student_opt_out_peer_share: ref.hw_student_opt_out_peer_share,
            teacher_hidden_from_peers: ref.hw_teacher_hidden_from_peers,
          }
        : null;
      const ctx = accessMap.get(String(ref.course_id)) || {
        staffRole: null,
        paidMemberActive: false,
        courseEnrollmentActive: false,
      };

      if (ref.ref_kind === 'lesson_lecture' || ref.ref_kind === 'lesson_prompt') {
        if (rules.canWatchLesson(actor, course, lesson, ctx)) {
          allowed = true;
          break;
        }
      } else if (ref.ref_kind === 'student_draft') {
        // 学生草稿图：仅本人可读（老师不读未提交草稿，纯教务更不可读）
        if (hw && viewerSub && viewerSub === String(hw.student_subject_id || '').toLowerCase()) {
          allowed = true;
          break;
        }
      } else if (ref.ref_kind === 'teacher_draft') {
        // 老师未发布批改草稿图：仅具备本课批改权的人可读（学生本人和纯教务均不可读）
        if (rules.canGradeCourse(actor, course, ctx.staffRole)) {
          allowed = true;
          break;
        }
      } else if (ref.ref_kind === 'homework_attempt') {
        // 学生正式提交轮次图：
        // 1) 本人永久历史回看（独立于上下架和会员到期）；
        // 2) 本课授权批改老师（canGradeCourse，不含纯 course.manage！）；
        // 3) 完结互看同学（仅限已通过作业的 latest_passed_attempt_no 且双轨隐藏均为 false）。
        if (rules.canReadOwnHomeworkHistory(actor, hw)) {
          allowed = true;
          break;
        }
        if (rules.canGradeCourse(actor, course, ctx.staffRole)) {
          allowed = true;
          break;
        }
        const isPeerVisibleAttempt = hw
          && hw.status === 'passed'
          && !hw.student_opt_out_peer_share
          && !hw.teacher_hidden_from_peers
          && Number(ref.ref_attempt_no) === Number(hw.latest_passed_attempt_no);
        if (isPeerVisibleAttempt && rules.canReadPeerHomeworks(actor, course, lesson, ctx)) {
          allowed = true;
          break;
        }
      } else if (ref.ref_kind === 'homework_review') {
        // 老师正式评语/勘误图：
        // 1) 本人永久历史回看（含历史 v1/v2 所有版本）；
        // 2) 本课授权批改老师；
        // 3) 完结互看同学：仅放行 latest_passed_attempt_no 的最新生效版本（version_no === latest_review_version）！
        //    勘误 v2 移除的旧图 P1 对互看同学实时返回 404！
        if (rules.canReadOwnHomeworkHistory(actor, hw)) {
          allowed = true;
          break;
        }
        if (rules.canGradeCourse(actor, course, ctx.staffRole)) {
          allowed = true;
          break;
        }
        const isLatestPassedReview = hw
          && hw.status === 'passed'
          && !hw.student_opt_out_peer_share
          && !hw.teacher_hidden_from_peers
          && Number(ref.review_attempt_no) === Number(hw.latest_passed_attempt_no)
          && Number(ref.review_version_no) === Number(ref.review_attempt_latest_version);
        if (isLatestPassedReview && rules.canReadPeerHomeworks(actor, course, lesson, ctx)) {
          allowed = true;
          break;
        }
      }
    }
  }

  if (!allowed) {
    throw createError(404, '附件不存在或无权访问');
  }

  const filePath = resolveAttachmentFilePath(att.storage_key);
  if (!fs.existsSync(filePath)) {
    throw createError(404, '附件文件已失效');
  }

  return {
    id: att.id,
    filePath,
    mimeType: 'image/webp',
    byteSize: att.byte_size,
    etag: '"' + att.sha256 + '"',
  };
}

// ---------- 6. 两阶段可重试垃圾回收（挂入 storageRetention.purgeStorageData） ----------
async function cleanupOrphanCourseAttachments(options = {}) {
  const graceHours = options.graceHours != null ? Number(options.graceHours) : Number(process.env.COURSE_ATTACHMENT_ORPHAN_HOURS || 48);
  const batchSize = Math.min(Math.max(parseInt(options.batchSize, 10) || 200, 1), 200);
  const maxBatches = Math.min(Math.max(parseInt(options.maxBatches, 10) || 20, 1), 200);
  const maxAttempts = Math.min(Math.max(parseInt(options.maxAttempts, 10) || 10, 1), 50);
  const unlinkFn = typeof options.unlinkFn === 'function' ? options.unlinkFn : fs.promises.unlink;

  let claimedCount = 0;
  let deletedFiles = 0;
  let failedFiles = 0;

  // 第一阶段：分批原子摘牌 active -> pending_delete
  for (let b = 0; b < maxBatches; b++) {
    const client = await pool.connect();
    let claimed = [];
    try {
      await txControl.begin(client);
      claimed = await attachmentRepo.claimUnreferencedToPendingDelete({ graceHours, batchSize }, client);
      await txControl.commit(client);
    } catch (err) {
      await txControl.rollback(client).catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    claimedCount += claimed.length;
    if (claimed.length < batchSize) break;
  }

  // 第二阶段：逐条删盘，成功/ENOENT 置 deleted，失败保留 pending_delete 并累加 delete_attempts
  const pending = await attachmentRepo.listPendingDeleteBatch({ maxAttempts, batchSize });
  for (const item of pending) {
    let filePath;
    try {
      filePath = resolveAttachmentFilePath(item.storage_key);
    } catch (err) {
      await attachmentRepo.recordDeleteError(item.id, 'INVALID_KEY:' + err.message);
      failedFiles += 1;
      continue;
    }

    try {
      await unlinkFn(filePath);
      await attachmentRepo.markDeleted(item.id);
      deletedFiles += 1;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        await attachmentRepo.markDeleted(item.id);
        deletedFiles += 1;
      } else {
        const msg = (err && err.code ? err.code + ':' : '') + (err && err.message ? err.message : String(err));
        await attachmentRepo.recordDeleteError(item.id, msg);
        failedFiles += 1;
      }
    }
  }

  const prunedTombstones = await attachmentRepo.pruneOldDeletedTombstones(30);
  const stubbornFailures = await attachmentRepo.countStubbornDeleteFailures(3);

  return {
    ok: stubbornFailures === 0,
    claimedCount,
    deletedFiles,
    failedFiles,
    prunedTombstones,
    stubbornFailures,
  };
}

module.exports = {
  MAX_CONTENT_LENGTH_BYTES,
  MAX_OUTPUT_WEBP_BYTES,
  MAX_INFLIGHT_COURSE_UPLOADS,
  MAX_CONCURRENT_COURSE_IMAGE_ENCODE,
  createUploadAdmissionController,
  defaultAdmissionController,
  EncodeSemaphore,
  defaultEncodeSemaphore,
  uploadDir,
  resolveAttachmentFilePath,
  encodeCourseImage,
  saveCourseAttachment,
  validateAndLockAttachmentsForMarkdown,
  syncMutableMarkdownRefs,
  bindPermanentMarkdownRefs,
  readAttachmentForRequest,
  cleanupOrphanCourseAttachments,
};
