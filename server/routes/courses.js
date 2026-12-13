// ========== 在线课程前台 HTTP 路由（2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §4.2、§7.2(1)。
// 职责（route 层，0 SQL / 0 网络）：参数转交、上传前置准入闸门、缓存与 ETag 响应头、统一错误出口。
'use strict';

const express = require('express');
const fs = require('fs');
const multer = require('multer');
const asyncHandler = require('../middleware/async');
const rateLimit = require('../middleware/rateLimit');
const { requireLogin, requireAnyPermission, setPrivateNoStore } = require('../middleware/auth');
const courseService = require('../application/courseService');
const attachmentService = require('../application/courseAttachmentService');
const mediaService = require('../application/courseMediaService');
const qaService = require('../application/courseQaService');

const router = express.Router();

// 在线课程当前处于灰度测试期：前台全部接口统一要求登录并持有 course.access（或全局 course.admin_all）；
// 附件读写另放行 course.grade 以便后台纯批改助教查看学生作业图与上传批注图（服务层仍严格按六项裁决函数逐课隔离）。
const requireCourseFrontendAccess = requireAnyPermission(['course.access', 'course.admin_all']);
const requireCourseAttachmentAccess = requireAnyPermission(['course.access', 'course.admin_all', 'course.grade']);

const uploadRateLimit = rateLimit({
  prefix: 'course-attachment-upload',
  windowMs: 5 * 60 * 1000,
  max: 60,
  getKey: (req) => (req.authUser && req.authUser.username) || req.ip || '',
  message: '图片上传过于频繁，请稍后再试',
});

const writeRateLimit = rateLimit({
  prefix: 'course-homework-write',
  windowMs: 5 * 60 * 1000,
  max: 120,
  getKey: (req) => (req.authUser && req.authUser.username) || req.ip || '',
  message: '操作过于频繁，请稍后再试',
});

const uploadMemory = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: attachmentService.MAX_CONTENT_LENGTH_BYTES,
    files: 1,
  },
});

function handleMulterSingle(fieldName) {
  return function (req, res, next) {
    uploadMemory.single(fieldName)(req, res, function (err) {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ code: 'payload_too_large', error: '单张图片不能超过 2.5MB' });
        }
        return res.status(400).json({ code: 'upload_invalid', error: '上传文件格式不正确：' + err.message });
      }
      return next(err);
    });
  };
}

function sendError(res, err) {
  const status = err && err.status ? err.status : 500;
  if (status >= 500) {
    console.error('[courses] 接口异常:', err && err.stack ? err.stack : err);
    return res.status(500).json({ error: '服务器内部错误，请稍后重试' });
  }
  const body = { error: err.message || '请求失败' };
  if (err.code) body.code = err.code;
  if (err.denied) body.denied = err.denied;
  if (err.permission) body.permission = err.permission;
  if (err.accessLevel) body.accessLevel = err.accessLevel;
  if (err.courseStatus) body.courseStatus = err.courseStatus;
  if (err.lessonStatus) body.lessonStatus = err.lessonStatus;
  if (err.hasOwnHistoryHomework !== undefined) body.hasOwnHistoryHomework = err.hasOwnHistoryHomework;
  if (err.ownHomeworkId !== undefined) body.ownHomeworkId = err.ownHomeworkId;
  if (err.currentStudentRevision !== undefined) body.currentStudentRevision = err.currentStudentRevision;
  if (err.currentStatus !== undefined) body.currentStatus = err.currentStatus;
  if (err.activeAttemptNo !== undefined) body.activeAttemptNo = err.activeAttemptNo;
  return res.status(status).json(body);
}

function etagMatches(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || !etag) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (raw === '*') return true;
  return raw.split(',').some((part) => {
    const token = part.trim().replace(/^W\//i, '');
    return token === etag;
  });
}

// ---------- 固定路径优先注册 ----------

// 1. 课程大厅列表（灰度期须登录并具备 course.access / course.admin_all）
router.get('/', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.listCourses(req.authUser));
  } catch (err) {
    sendError(res, err);
  }
}));

// 2. 独立本人历史作业列表与详情（不受课程/课时归档或会员到期影响）
router.get('/my-homeworks', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.listMyHomeworks(req.authUser));
  } catch (err) {
    sendError(res, err);
  }
}));

router.get('/my-homeworks/:homeworkId', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.getMyHomeworkDetail(req.authUser, req.params.homeworkId));
  } catch (err) {
    sendError(res, err);
  }
}));

// 3. 受控图片上传（严格顺序：requireLogin -> requireCourseAttachmentAccess -> uploadRateLimit -> admissionGuard -> multer -> service）
router.post(
  '/attachments',
  requireLogin,
  requireCourseAttachmentAccess,
  uploadRateLimit,
  (req, res, next) => attachmentService.defaultAdmissionController.middleware(req, res, next),
  handleMulterSingle('file'),
  asyncHandler(async (req, res) => {
    setPrivateNoStore(res);
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: '请上传图片文件（字段名 file）' });
    }
    try {
      const result = await attachmentService.saveCourseAttachment({
        actor: req.authUser,
        buffer: req.file.buffer,
      });
      res.status(201).json(result);
    } catch (err) {
      sendError(res, err);
    }
  })
);

// 4. 受控图片读取（严格先实时鉴权，后比对私有 ETag 返回 304）
router.get('/attachments/:id', requireLogin, requireCourseAttachmentAccess, asyncHandler(async (req, res) => {
  try {
    const fileInfo = await attachmentService.readAttachmentForRequest({
      actor: req.authUser || null,
      attachmentId: req.params.id,
    });
    res.setHeader('Content-Type', fileInfo.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Vary', 'Cookie');
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    res.setHeader('ETag', fileInfo.etag);

    if (etagMatches(req.headers['if-none-match'], fileInfo.etag)) {
      return res.status(304).end();
    }
    res.setHeader('Content-Length', String(fileInfo.byteSize));
    const stream = fs.createReadStream(fileInfo.filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        setPrivateNoStore(res);
        res.status(404).json({ error: '附件文件不可用' });
      }
    });
    stream.pipe(res);
  } catch (err) {
    setPrivateNoStore(res);
    sendError(res, err);
  }
}));

// ---------- 动态课程与课时路由（灰度期统一校验 course.access / course.admin_all） ----------

router.get('/:courseId', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.getCourseDetail(req.authUser, req.params.courseId));
  } catch (err) {
    sendError(res, err);
  }
}));

router.get('/:courseId/lessons/:lessonId', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.getLessonDetail(req.authUser, req.params.courseId, req.params.lessonId));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/:courseId/lessons/:lessonId/view', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.markLessonViewed(req.authUser, req.params.courseId, req.params.lessonId));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/:courseId/lessons/:lessonId/complete', requireLogin, requireCourseFrontendAccess, writeRateLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.toggleLessonComplete(req.authUser, req.params.courseId, req.params.lessonId, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.put('/:courseId/lessons/:lessonId/homework/draft', requireLogin, requireCourseFrontendAccess, writeRateLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.saveHomeworkDraft(req.authUser, req.params.courseId, req.params.lessonId, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/:courseId/lessons/:lessonId/homework/submit', requireLogin, requireCourseFrontendAccess, writeRateLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.submitHomework(req.authUser, req.params.courseId, req.params.lessonId, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/:courseId/lessons/:lessonId/homework/withdraw', requireLogin, requireCourseFrontendAccess, writeRateLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.withdrawHomework(req.authUser, req.params.courseId, req.params.lessonId, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.patch('/:courseId/lessons/:lessonId/homework/peer-opt-out', requireLogin, requireCourseFrontendAccess, writeRateLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.updatePeerOptOut(req.authUser, req.params.courseId, req.params.lessonId, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.get('/:courseId/lessons/:lessonId/peer-homeworks', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.listPeerHomeworks(req.authUser, req.params.courseId, req.params.lessonId, req.query || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.get('/:courseId/lessons/:lessonId/peer-homeworks/:homeworkId', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await courseService.getPeerHomeworkDetail(
      req.authUser,
      req.params.courseId,
      req.params.lessonId,
      req.params.homeworkId
    ));
  } catch (err) {
    sendError(res, err);
  }
}));

// ---------- 第三阶段：受控 10s 音频分片与 2K 无损 PPT 流（严格先 canWatchLesson 鉴权） ----------

function sendControlledMediaFile(req, res, fileInfo) {
  res.setHeader('Content-Type', fileInfo.contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Vary', 'Cookie');
  res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
  res.setHeader('ETag', fileInfo.etag);

  if (etagMatches(req.headers['if-none-match'], fileInfo.etag)) {
    return res.status(304).end();
  }
  if (fileInfo.useAccel) {
    res.setHeader('X-Accel-Redirect', fileInfo.accelPath);
    return res.status(200).end();
  }
  res.setHeader('Content-Length', String(fileInfo.byteSize));
  const stream = fs.createReadStream(fileInfo.filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      setPrivateNoStore(res);
      res.status(404).json({ error: '媒体文件不可用' });
    }
  });
  stream.pipe(res);
}

router.get('/:courseId/lessons/:lessonId/media/init', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  try {
    const fileInfo = await mediaService.resolveMediaFileForRequest(req.authUser, req.params.courseId, req.params.lessonId, 'init');
    sendControlledMediaFile(req, res, fileInfo);
  } catch (err) {
    setPrivateNoStore(res);
    sendError(res, err);
  }
}));

router.get('/:courseId/lessons/:lessonId/media/seg/:segIndex', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  try {
    const fileInfo = await mediaService.resolveMediaFileForRequest(req.authUser, req.params.courseId, req.params.lessonId, 'seg', req.params.segIndex);
    sendControlledMediaFile(req, res, fileInfo);
  } catch (err) {
    setPrivateNoStore(res);
    sendError(res, err);
  }
}));

router.get('/:courseId/lessons/:lessonId/media/playlist.m3u8', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const m3u8 = await mediaService.buildHlsPlaylistForLesson(req.authUser, req.params.courseId, req.params.lessonId);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).send(m3u8);
  } catch (err) {
    sendError(res, err);
  }
}));

router.get('/:courseId/lessons/:lessonId/media/slide/:index', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  try {
    const fileInfo = await mediaService.resolveMediaFileForRequest(req.authUser, req.params.courseId, req.params.lessonId, 'slide', req.params.index);
    sendControlledMediaFile(req, res, fileInfo);
  } catch (err) {
    setPrivateNoStore(res);
    sendError(res, err);
  }
}));

router.get('/:courseId/lessons/:lessonId/media/thumb/:index', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  try {
    const fileInfo = await mediaService.resolveMediaFileForRequest(req.authUser, req.params.courseId, req.params.lessonId, 'thumb', req.params.index);
    sendControlledMediaFile(req, res, fileInfo);
  } catch (err) {
    setPrivateNoStore(res);
    sendError(res, err);
  }
}));

router.get('/:courseId/lessons/:lessonId/media/asset/:filename', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  try {
    const fileInfo = await mediaService.resolveMediaFileForRequest(req.authUser, req.params.courseId, req.params.lessonId, 'asset', req.params.filename);
    sendControlledMediaFile(req, res, fileInfo);
  } catch (err) {
    setPrivateNoStore(res);
    sendError(res, err);
  }
}));

// ---------- 第三阶段：课中随堂弹点作业与课后问答 ----------

router.get('/:courseId/lessons/:lessonId/exercises', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await qaService.getLessonExercises(req.authUser, req.params.courseId, req.params.lessonId));
  } catch (err) {
    sendError(res, err);
  }
}));

router.put('/:courseId/lessons/:lessonId/exercises/:exerciseId', requireLogin, requireCourseFrontendAccess, writeRateLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await qaService.saveLessonExerciseAnswer(
      req.authUser, req.params.courseId, req.params.lessonId, req.params.exerciseId, req.body || {}
    ));
  } catch (err) {
    sendError(res, err);
  }
}));

router.get('/:courseId/lessons/:lessonId/questions', requireLogin, requireCourseFrontendAccess, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    res.json(await qaService.listLessonQuestions(req.authUser, req.params.courseId, req.params.lessonId, req.query || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/:courseId/lessons/:lessonId/questions', requireLogin, requireCourseFrontendAccess, writeRateLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const created = await qaService.createLessonQuestion(req.authUser, req.params.courseId, req.params.lessonId, req.body || {});
    res.status(201).json(created);
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/:courseId/lessons/:lessonId/questions/:questionId/replies', requireLogin, requireCourseFrontendAccess, writeRateLimit, asyncHandler(async (req, res) => {
  setPrivateNoStore(res);
  try {
    const created = await qaService.replyLessonQuestion(
      req.authUser, req.params.courseId, req.params.lessonId, req.params.questionId, req.body || {}
    );
    res.status(201).json(created);
  } catch (err) {
    sendError(res, err);
  }
}));

module.exports = router;
