// ========== 在线课程后台管理与作业批改工作台 HTTP 路由（2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §7.2(2)。
// 职责（route 层，0 SQL / 0 网络）：挂载于 /api/admin/courses（须先于通用 /api/admin），
// 全部接口强制 requireLogin + private, no-store + 服务层精确范围裁决。
'use strict';

const express = require('express');
const multer = require('multer');
const asyncHandler = require('../middleware/async');
const { requireLogin, requireAnyPermission, requirePermission, setPrivateNoStore } = require('../middleware/auth');
const rateLimit = require('../middleware/rateLimit');
const adminCourseService = require('../application/adminCourseService');
const mediaService = require('../application/courseMediaService');
const qaService = require('../application/courseQaService');

const uploadPackMemory = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: mediaService.MAX_PACK_ZIP_BYTES,
    files: 1,
  },
});

function handlePackUpload(req, res, next) {
  uploadPackMemory.single('file')(req, res, function (err) {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ code: 'payload_too_large', error: '课程包不能超过 60MB' });
    }
    return res.status(400).json({ code: 'upload_invalid', error: '上传课程包格式无效：' + (err.message || '') });
  });
}

const router = express.Router();

const requireCourseStaff = requireAnyPermission(['course.admin_all', 'course.manage', 'course.grade']);
const requireCourseGrader = requirePermission('course.grade');
const videoMetaLimiter = rateLimit({
  prefix: 'admin-course-video-meta',
  windowMs: 60 * 1000,
  max: 30,
  getKey: (req) => (req.authUser && (req.authUser.subject_identity || req.authUser.username)) || req.ip || 'anon',
  message: '视频时长读取过于频繁，请稍后再试',
});

function sendError(res, err) {
  const status = err && err.status ? err.status : 500;
  if (status >= 500) {
    console.error('[admin-courses] 接口异常:', err && err.stack ? err.stack : err);
    return res.status(500).json({ error: '服务器内部错误，请稍后重试' });
  }
  const body = { error: err.message || '请求失败' };
  const passKeys = [
    'code', 'denied', 'permission', 'homeworkCount',
    'submissionState', 'allowRevisionAfterClose', 'submittedCount', 'needsRevisionCount',
    'canOverrideUnfinishedRevision', 'currentStatus', 'activeAttemptNo',
    'currentTeacherDraftRevision', 'currentLatestReviewVersion',
  ];
  passKeys.forEach((k) => {
    if (err[k] !== undefined) body[k] = err[k];
  });
  return res.status(status).json(body);
}

router.use(requireLogin, (req, res, next) => {
  setPrivateNoStore(res);
  next();
});

// ---------- 1. 作业批改工作台固定前缀（必须先于 /:courseId） ----------

router.get('/homeworks/counts', requireCourseGrader, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.getWorkbenchCounts(req.authUser, req.query || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.get('/homeworks', requireCourseGrader, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.listWorkbenchHomeworks(req.authUser, req.query || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.get('/homeworks/:id', requireCourseGrader, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.getWorkbenchHomeworkDetail(req.authUser, req.params.id));
  } catch (err) {
    sendError(res, err);
  }
}));

router.put('/homeworks/:id/draft', requireCourseGrader, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.saveTeacherDraft(req.authUser, req.params.id, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/homeworks/:id/grade', requireCourseGrader, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.gradeHomework(req.authUser, req.params.id, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/homeworks/:id/errata', requireCourseGrader, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.appendReviewErrata(req.authUser, req.params.id, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.patch('/homeworks/:id/moderation', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.moderateHomework(req.authUser, req.params.id, req.body || {}, { requestId: req.requestId }));
  } catch (err) {
    sendError(res, err);
  }
}));

// ---------- 2. 课程与章节课时排课 ----------

router.get('/users', requireAnyPermission(['course.admin_all', 'course.manage']), asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.searchSelectableUsers(req.authUser, req.query || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/video-meta', requireAnyPermission(['course.admin_all', 'course.manage']), videoMetaLimiter, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.resolveBilibiliVideoMeta(req.authUser, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.get('/', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.listAdminCourses(req.authUser));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/', requireAnyPermission(['course.admin_all', 'course.manage']), asyncHandler(async (req, res) => {
  try {
    const result = await adminCourseService.createCourse(req.authUser, req.body || {}, { requestId: req.requestId });
    res.status(201).json(result);
  } catch (err) {
    sendError(res, err);
  }
}));

router.get('/:courseId', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.getAdminCourseDetail(req.authUser, req.params.courseId));
  } catch (err) {
    sendError(res, err);
  }
}));

router.patch('/:courseId', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.updateCourse(req.authUser, req.params.courseId, req.body || {}, { requestId: req.requestId }));
  } catch (err) {
    sendError(res, err);
  }
}));

router.delete('/:courseId', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.deleteCourse(req.authUser, req.params.courseId, { requestId: req.requestId }));
  } catch (err) {
    sendError(res, err);
  }
}));

// 课程级工作人员
router.get('/:courseId/staff', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.listStaff(req.authUser, req.params.courseId));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/:courseId/staff', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    const result = await adminCourseService.addStaff(req.authUser, req.params.courseId, req.body || {}, { requestId: req.requestId });
    res.status(201).json(result);
  } catch (err) {
    sendError(res, err);
  }
}));

router.patch('/:courseId/staff/:staffId', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.updateStaff(req.authUser, req.params.courseId, req.params.staffId, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.delete('/:courseId/staff/:staffId', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.removeStaff(req.authUser, req.params.courseId, req.params.staffId, { requestId: req.requestId }));
  } catch (err) {
    sendError(res, err);
  }
}));

// 单课白名单
router.get('/:courseId/enrollments', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.listEnrollments(req.authUser, req.params.courseId));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/:courseId/enrollments', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    const result = await adminCourseService.addEnrollment(req.authUser, req.params.courseId, req.body || {});
    res.status(201).json(result);
  } catch (err) {
    sendError(res, err);
  }
}));

router.patch('/:courseId/enrollments/:enrollmentId', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.updateEnrollment(req.authUser, req.params.courseId, req.params.enrollmentId, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

// 章节 CRUD
router.post('/:courseId/chapters', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    const result = await adminCourseService.createChapter(req.authUser, req.params.courseId, req.body || {});
    res.status(201).json(result);
  } catch (err) {
    sendError(res, err);
  }
}));

router.patch('/:courseId/chapters/:chapterId', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.updateChapter(req.authUser, req.params.courseId, req.params.chapterId, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.delete('/:courseId/chapters/:chapterId', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.deleteChapter(req.authUser, req.params.courseId, req.params.chapterId));
  } catch (err) {
    sendError(res, err);
  }
}));

// 课时 CRUD 与正交双开关
router.post('/:courseId/lessons', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    const result = await adminCourseService.createLesson(req.authUser, req.params.courseId, req.body || {});
    res.status(201).json(result);
  } catch (err) {
    sendError(res, err);
  }
}));

router.patch('/:courseId/lessons/:lessonId', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.updateLesson(req.authUser, req.params.courseId, req.params.lessonId, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
}));

router.delete('/:courseId/lessons/:lessonId', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.deleteLesson(req.authUser, req.params.courseId, req.params.lessonId));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/:courseId/lessons/:lessonId/submission-state', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.setLessonSubmissionState(
      req.authUser, req.params.courseId, req.params.lessonId, req.body || {}, { requestId: req.requestId }
    ));
  } catch (err) {
    sendError(res, err);
  }
}));

router.post('/:courseId/lessons/:lessonId/peer-share', requireCourseStaff, asyncHandler(async (req, res) => {
  try {
    res.json(await adminCourseService.setLessonPeerShareState(
      req.authUser, req.params.courseId, req.params.lessonId, req.body || {}, { requestId: req.requestId }
    ));
  } catch (err) {
    sendError(res, err);
  }
}));

// ---------- 第三阶段：课程包上传（仅 canManageCourse）、时间轴校准与课后问答管理 ----------

router.post(
  '/:courseId/lessons/:lessonId/media-pack',
  requireAnyPermission(['course.admin_all', 'course.manage']),
  handlePackUpload,
  asyncHandler(async (req, res) => {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ code: 'missing_file', error: '请上传课程包 .zip 文件（字段名 file）' });
    }
    try {
      const replaceLectureMarkdown = req.body && req.body.replaceLectureMarkdown === 'false' ? false : true;
      const result = await mediaService.uploadLessonMediaPack(
        req.authUser,
        req.params.courseId,
        req.params.lessonId,
        req.file.buffer,
        { replaceLectureMarkdown }
      );
      res.status(200).json(result);
    } catch (err) {
      sendError(res, err);
    }
  })
);

router.put(
  '/:courseId/lessons/:lessonId/timeline',
  requireAnyPermission(['course.admin_all', 'course.manage']),
  asyncHandler(async (req, res) => {
    try {
      res.json(await mediaService.updateLessonTimeline(
        req.authUser, req.params.courseId, req.params.lessonId, req.body || {}
      ));
    } catch (err) {
      sendError(res, err);
    }
  })
);

router.patch(
  '/:courseId/lessons/:lessonId/questions/:questionId',
  requireCourseStaff,
  asyncHandler(async (req, res) => {
    try {
      res.json(await qaService.moderateLessonQuestion(
        req.authUser, req.params.courseId, req.params.lessonId, req.params.questionId, req.body || {}
      ));
    } catch (err) {
      sendError(res, err);
    }
  })
);

module.exports = router;
