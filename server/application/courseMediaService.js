// ========== 在线课程音频+2K无损PPT媒体包应用服务（2026-12-13） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §9.2–§9.4。
// 职责（application 层，0 SQL / 0 网络）：
// 1) 零第三方依赖纯 Node ZIP 安全解包与校验（防 Zip Slip、白名单后缀、体积与文件数硬上限、原子落盘）
// 2) 实时 canWatchLesson 鉴权 + 私有 ETag + X-Accel-Redirect / 流式读取分片与 2K PPT
// 3) 讲师专属时间轴（PPT 翻页秒、讲义章节锚点、随堂作业弹点）校准保存
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { DATA_DIR } = require('../db');
const courseRepo = require('../repositories/courseRepository');
const mediaRepo = require('../repositories/courseMediaRepository');
const rules = require('../domain/courseRules');

const MAX_PACK_ZIP_BYTES = 60 * 1024 * 1024;          // 60 MiB 压缩包硬上限
const MAX_PACK_UNCOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MiB 解压总上限
const MAX_PACK_FILES = 1200;

const ALLOWED_ENTRY_PATTERNS = [
  /^manifest\.json$/,
  /^audio\/(playlist\.m3u8|init\.czs|seg_\d{4}\.czs)$/,
  /^slides\/slide_\d{2,3}\.webp$/,
  /^thumbs\/thumb_\d{2,3}\.webp$/,
  /^assets\/[a-zA-Z0-9._\-\u4e00-\u9fff]{1,120}\.(png|webp|jpg|jpeg)$/,
];

function createError(status, message, code, extra) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function getCourseMediaDir() {
  const envDir = String(process.env.COURSE_MEDIA_DIR || '').trim();
  return envDir ? path.resolve(envDir) : path.join(DATA_DIR, 'course-media');
}

function parsePositiveId(raw, label) {
  const s = String(raw == null ? '' : raw).trim();
  if (!/^\d{1,18}$/.test(s) || BigInt(s) <= 0n) {
    throw createError(404, `${label || '资源'}不存在`);
  }
  return s;
}

function isAllowedPackEntryPath(entryName) {
  if (!entryName || typeof entryName !== 'string') return false;
  if (entryName.includes('\0') || entryName.includes('\\') || entryName.startsWith('/')) return false;
  const parts = entryName.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return false;
  return ALLOWED_ENTRY_PATTERNS.some((re) => re.test(entryName));
}

// 纯 Node ZIP 解析器（仅支持标准 STORED=0 / DEFLATE=8，拒绝加密、符号链接与路径穿越）
function parseZipBufferStrict(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw createError(400, '上传的文件不是有效的 ZIP 压缩包', 'invalid_zip');
  }
  if (buffer.length > MAX_PACK_ZIP_BYTES) {
    throw createError(413, '课程包不能超过 60MB', 'payload_too_large');
  }

  // 查找 End of Central Directory (0x06054b50)
  const minPos = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let pos = buffer.length - 22; pos >= minPos; pos--) {
    if (buffer.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw createError(400, '无效的 ZIP 文件尾（EOCD 缺失）', 'invalid_zip');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0 || totalEntries > MAX_PACK_FILES) {
    throw createError(400, `课程包文件数量超出允许范围（1–${MAX_PACK_FILES}）`, 'invalid_zip_count');
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw createError(400, 'ZIP 中央目录偏移损坏', 'invalid_zip');
  }

  const entries = new Map();
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw createError(400, 'ZIP 中央目录头损坏', 'invalid_zip');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compSize = buffer.readUInt32LE(cursor + 20);
    const uncompSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    if (flags & 0x01) {
      throw createError(400, '不支持加密的 ZIP 课程包', 'invalid_zip_encrypted');
    }
    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    // 跳过纯目录条目
    if (rawName.endsWith('/')) continue;

    if (!isAllowedPackEntryPath(rawName)) {
      throw createError(400, `课程包包含非法或不被允许的文件路径：${rawName.slice(0, 80)}`, 'invalid_zip_entry');
    }
    if (entries.has(rawName)) {
      throw createError(400, `课程包存在重复文件：${rawName}`, 'invalid_zip_duplicate');
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_PACK_UNCOMPRESSED_BYTES) {
      throw createError(413, '课程包解压后总大小不能超过 100MB', 'payload_too_large');
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw createError(400, `ZIP 本地文件头损坏：${rawName}`, 'invalid_zip');
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buffer.length) {
      throw createError(400, `ZIP 数据段越界：${rawName}`, 'invalid_zip');
    }

    const rawData = buffer.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) {
      content = Buffer.from(rawData);
    } else if (method === 8) {
      try {
        content = zlib.inflateRawSync(rawData, { maxOutputLength: MAX_PACK_UNCOMPRESSED_BYTES });
      } catch (_) {
        throw createError(400, `ZIP 解压失败：${rawName}`, 'invalid_zip_inflate');
      }
    } else {
      throw createError(400, `不支持的 ZIP 压缩算法 (${method})：${rawName}`, 'invalid_zip_method');
    }

    entries.set(rawName, content);
  }

  if (!entries.has('manifest.json')) {
    throw createError(400, '课程包缺少必需的 manifest.json', 'missing_manifest');
  }
  return entries;
}

async function uploadLessonMediaPack(actor, rawCourseId, rawLessonId, zipBuffer, opts = {}) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');

  const course = await courseRepo.findCourseById(courseId);
  if (!course) throw createError(404, '课程不存在');
  const sub = rules.actorSubjectId(actor);
  const staffRole = await courseRepo.getCourseStaffRole(courseId, sub);
  if (!rules.canManageCourse(actor, course, staffRole)) {
    throw createError(403, '仅课程负责人或管理员可上传课程包', 'course_manage_denied');
  }

  const lesson = await mediaRepo.getLessonMediaRecord(courseId, lessonId);
  if (!lesson) throw createError(404, '课时不存在');

  const entries = parseZipBufferStrict(zipBuffer);
  let manifest;
  try {
    manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
  } catch (_) {
    throw createError(400, 'manifest.json 不是有效的 JSON', 'invalid_manifest');
  }
  const meta = rules.validateCoursePackManifest(manifest);

  // 强校验 manifest 中声明的音频 init/分片 与 PPT 文件均实际存在于包内
  const initPath = String(manifest.audio.init || 'audio/init.czs');
  if (!entries.has(initPath)) {
    throw createError(400, `课程包缺少音频初始化段：${initPath}`, 'missing_media_file');
  }
  for (let i = 0; i < manifest.audio.segments.length; i++) {
    const seg = manifest.audio.segments[i];
    const f = String(seg && seg.file || '');
    if (!entries.has(f)) {
      throw createError(400, `课程包缺少音频分片：${f}`, 'missing_media_file');
    }
  }
  for (let i = 0; i < manifest.slides.length; i++) {
    const sl = manifest.slides[i];
    const imgPath = String(sl && sl.image || '');
    if (!entries.has(imgPath)) {
      throw createError(400, `课程包缺少 PPT 页面：${imgPath}`, 'missing_media_file');
    }
  }

  // 生成新 packKey 并先写入临时目录再原子 rename
  const packKey = `l${lessonId}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const mediaRoot = getCourseMediaDir();
  await fs.promises.mkdir(mediaRoot, { recursive: true });
  const tmpDir = path.join(mediaRoot, `.tmp_${packKey}`);
  const finalDir = path.join(mediaRoot, packKey);

  try {
    await fs.promises.mkdir(tmpDir, { recursive: true });
    for (const [relPath, buf] of entries.entries()) {
      const target = path.join(tmpDir, relPath);
      const resolved = path.resolve(target);
      if (!resolved.startsWith(path.resolve(tmpDir) + path.sep)) {
        throw createError(400, '检测到非法解压目标路径', 'invalid_zip_entry');
      }
      await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
      await fs.promises.writeFile(resolved, buf);
    }
    await fs.promises.rename(tmpDir, finalDir);
  } catch (err) {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  // 把精校讲义正文中的 assets/<name> 自动重写为站内受控鉴权接口路径
  let handoutMd = String(manifest.handoutMarkdown || '');
  if (handoutMd) {
    const assetPrefix = `/api/courses/${encodeURIComponent(courseId)}/lessons/${encodeURIComponent(lessonId)}/media/asset/`;
    handoutMd = handoutMd.replace(/!\[([^\]]*)\]\(assets\/([^)]+)\)/g, (_, alt, fn) => {
      return `![${alt}](${assetPrefix}${encodeURIComponent(fn)})`;
    });
  }

  // 存入数据库时精简掉冗余大文本（handoutMarkdown 放 lecture_markdown，transcript 随 manifest 文件在磁盘保留或精简入库）
  const storedManifest = {
    schemaVersion: manifest.schemaVersion,
    lesson: manifest.lesson || {},
    audio: manifest.audio,
    slides: manifest.slides,
    transcript: Array.isArray(manifest.transcript) ? manifest.transcript : [],
    handoutAnchors: Array.isArray(manifest.handoutAnchors) ? manifest.handoutAnchors : [],
  };
  const inlineExercises = Array.isArray(manifest.exercises) ? manifest.exercises : [];
  const durationLabel = rules.formatVideoDuration(meta.durationSec);
  const replaceLecture = opts.replaceLectureMarkdown !== false && Boolean(handoutMd);

  let updated;
  try {
    updated = await mediaRepo.updateLessonMediaPack(courseId, lessonId, {
      deliveryMode: 'audio_ppt',
      mediaPackKey: packKey,
      mediaManifestJson: storedManifest,
      inlineExercisesJson: inlineExercises,
      videoDurationLabel: durationLabel,
      replaceLectureMarkdown: replaceLecture,
      lectureMarkdown: handoutMd,
    });
  } catch (err) {
    await fs.promises.rm(finalDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  // 数据库更新成功后清理旧 pack 目录
  const oldKey = String(lesson.media_pack_key || '').trim();
  if (oldKey && oldKey !== packKey && rules.MEDIA_PACK_KEY_RE.test(oldKey)) {
    const oldDir = path.join(mediaRoot, oldKey);
    await fs.promises.rm(oldDir, { recursive: true, force: true }).catch(() => {});
  }

  return {
    lessonId,
    courseId,
    deliveryMode: updated.delivery_mode,
    mediaPackKey: updated.media_pack_key,
    durationSec: meta.durationSec,
    durationLabel: updated.video_duration_label,
    segmentCount: meta.segmentCount,
    slideCount: meta.slideCount,
    exerciseCount: inlineExercises.length,
    lectureReplaced: replaceLecture,
    mediaUpdatedAt: updated.media_updated_at,
  };
}

async function updateLessonTimeline(actor, rawCourseId, rawLessonId, body) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const course = await courseRepo.findCourseById(courseId);
  if (!course) throw createError(404, '课程不存在');
  const sub = rules.actorSubjectId(actor);
  const staffRole = await courseRepo.getCourseStaffRole(courseId, sub);
  if (!rules.canManageCourse(actor, course, staffRole)) {
    throw createError(403, '仅课程负责人或管理员可校准时间轴', 'course_manage_denied');
  }
  const lesson = await mediaRepo.getLessonMediaRecord(courseId, lessonId);
  if (!lesson) throw createError(404, '课时不存在');
  if (lesson.delivery_mode !== 'audio_ppt' || !lesson.media_pack_key) {
    throw createError(400, '当前课时未上传音频+PPT课程包', 'no_media_pack');
  }

  const next = rules.validateTimelineUpdate(
    body || {},
    lesson.media_manifest_json || {},
    lesson.inline_exercises_json || []
  );
  const updated = await mediaRepo.updateLessonTimeline(courseId, lessonId, next);
  return {
    lessonId,
    courseId,
    slides: (updated.media_manifest_json && updated.media_manifest_json.slides) || [],
    handoutAnchors: (updated.media_manifest_json && updated.media_manifest_json.handoutAnchors) || [],
    exercises: updated.inline_exercises_json || [],
    mediaUpdatedAt: updated.media_updated_at,
  };
}

async function requireWatchableMediaLesson(actor, rawCourseId, rawLessonId) {
  const courseId = parsePositiveId(rawCourseId, '课程');
  const lessonId = parsePositiveId(rawLessonId, '课时');
  const course = await courseRepo.findCourseById(courseId);
  if (!course) throw createError(404, '课程不存在');
  const lesson = await mediaRepo.getLessonMediaRecord(courseId, lessonId);
  if (!lesson) throw createError(404, '课时不存在');

  const ctx = await courseRepo.loadLessonAccessContext(actor, courseId, lessonId);
  if (!rules.canWatchLesson(actor, course, lesson, ctx)) {
    throw createError(403, '当前账号无权访问该课时媒体资源', 'lesson_access_denied');
  }
  const packKey = String(lesson.media_pack_key || '').trim();
  if (lesson.delivery_mode !== 'audio_ppt' || !rules.MEDIA_PACK_KEY_RE.test(packKey)) {
    throw createError(404, '该课时暂无音频+PPT媒体包', 'media_pack_not_found');
  }
  return { courseId, lessonId, lesson, packKey };
}

async function resolveMediaFileForRequest(actor, rawCourseId, rawLessonId, kind, param) {
  const { lesson, packKey } = await requireWatchableMediaLesson(actor, rawCourseId, rawLessonId);
  const manifest = lesson.media_manifest_json || {};
  let relPath = '';
  let contentType = 'application/octet-stream';
  let cacheable = true;

  if (kind === 'init') {
    relPath = 'audio/init.czs';
    contentType = 'application/octet-stream';
  } else if (kind === 'seg') {
    const idx = Number(param);
    const segs = (manifest.audio && Array.isArray(manifest.audio.segments)) ? manifest.audio.segments : [];
    if (!Number.isInteger(idx) || idx < 0 || idx >= segs.length) {
      throw createError(404, '音频分片不存在');
    }
    const f = String(segs[idx] && segs[idx].file || '');
    if (!/^audio\/seg_\d{4}\.czs$/.test(f)) throw createError(404, '音频分片路径无效');
    relPath = f;
    contentType = 'application/octet-stream';
  } else if (kind === 'slide' || kind === 'thumb') {
    const idx = Number(param);
    const slides = Array.isArray(manifest.slides) ? manifest.slides : [];
    const found = slides.find((s) => Number(s && s.index) === idx);
    if (!found) throw createError(404, 'PPT 页面不存在');
    const candidate = kind === 'thumb' ? String(found.thumb || found.image || '') : String(found.image || '');
    if (!/^(slides\/slide_|thumbs\/thumb_)\d{2,3}\.webp$/.test(candidate)) {
      throw createError(404, 'PPT 资源路径无效');
    }
    relPath = candidate;
    contentType = 'image/webp';
  } else if (kind === 'asset') {
    const fn = String(param || '').trim();
    if (!/^[a-zA-Z0-9._\-\u4e00-\u9fff]{1,120}\.(png|webp|jpg|jpeg)$/.test(fn)) {
      throw createError(404, '讲义图片不存在');
    }
    relPath = `assets/${fn}`;
    const ext = path.extname(fn).toLowerCase();
    contentType = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
  } else {
    throw createError(404, '不支持的媒体资源类型');
  }

  const mediaRoot = getCourseMediaDir();
  const packDir = path.resolve(mediaRoot, packKey);
  const absPath = path.resolve(packDir, relPath);
  if (!absPath.startsWith(packDir + path.sep)) {
    throw createError(404, '资源路径非法');
  }
  let stat;
  try {
    stat = await fs.promises.stat(absPath);
  } catch (_) {
    throw createError(404, '媒体文件不存在');
  }
  if (!stat.isFile()) throw createError(404, '媒体文件不可用');

  const etag = `"${crypto.createHash('sha1').update(`${packKey}:${relPath}:${stat.size}:${Math.floor(stat.mtimeMs)}`).digest('hex')}"`;
  const accelPath = `/_internal_course_media/${packKey}/${relPath}`;
  return {
    filePath: absPath,
    accelPath,
    useAccel: process.env.USE_NGINX_ACCEL_COURSE_MEDIA === '1',
    contentType,
    byteSize: stat.size,
    etag,
    cacheable,
  };
}

async function buildHlsPlaylistForLesson(actor, rawCourseId, rawLessonId) {
  const { courseId, lessonId, lesson } = await requireWatchableMediaLesson(actor, rawCourseId, rawLessonId);
  const audio = (lesson.media_manifest_json && lesson.media_manifest_json.audio) || {};
  const segs = Array.isArray(audio.segments) ? audio.segments : [];
  if (!segs.length) throw createError(404, '音频分片列表为空');

  const baseUrl = `/api/courses/${encodeURIComponent(courseId)}/lessons/${encodeURIComponent(lessonId)}/media`;
  const targetDur = Math.ceil(Math.max(...segs.map((s) => Number(s.durationSec) || 10), 10));
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${targetDur}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-MAP:URI="${baseUrl}/init"`,
  ];
  for (let i = 0; i < segs.length; i++) {
    lines.push(`#EXTINF:${Number(segs[i].durationSec || 10).toFixed(3)},`);
    lines.push(`${baseUrl}/seg/${i}`);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

module.exports = {
  MAX_PACK_ZIP_BYTES,
  getCourseMediaDir,
  parseZipBufferStrict,
  uploadLessonMediaPack,
  updateLessonTimeline,
  resolveMediaFileForRequest,
  buildHlsPlaylistForLesson,
};
