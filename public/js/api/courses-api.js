// ========== 在线课程站内 HTTP 客户端（role: api_client，2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §4.2、§7.2。
// 职责：唯一负责在线课程前后台 API 调用与前端 Canvas 1600px / WebP 0.78 预压上传，
// 全部请求统一走 window.siteApi，不做 DOM 渲染。
(function (global) {
  'use strict';

  function apiClient() {
    if (!global.siteApi) throw new Error('siteApi 未就绪');
    return global.siteApi;
  }

  function qs(params) {
    var sp = new URLSearchParams();
    Object.keys(params || {}).forEach(function (k) {
      var v = params[k];
      if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
    });
    var s = sp.toString();
    return s ? '?' + s : '';
  }

  async function unwrap(promise) {
    var res = await promise;
    if (!res.ok) {
      var err = new Error((res.payload && res.payload.error) || res.error || ('请求失败（' + res.status + '）'));
      err.status = res.status;
      err.code = res.payload && res.payload.code;
      err.payload = res.payload;
      throw err;
    }
    return res.payload;
  }

  async function uploadAttachment(file) {
    var fd = new FormData();
    fd.append('file', file, (file && file.name) || 'image.webp');
    return unwrap(apiClient().request('/api/courses/attachments', {
      method: 'POST',
      body: fd,
    }));
  }

  global.CoursesApi = {
    // 前台
    listCourses: function () { return unwrap(apiClient().get('/api/courses')); },
    getCourse: function (courseId) { return unwrap(apiClient().get('/api/courses/' + encodeURIComponent(courseId))); },
    getLesson: function (courseId, lessonId) {
      return unwrap(apiClient().get('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId)));
    },
    markLessonViewed: function (courseId, lessonId) {
      return unwrap(apiClient().post('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/view', {}));
    },
    toggleLessonComplete: function (courseId, lessonId, completed) {
      return unwrap(apiClient().post('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/complete', { completed: !!completed }));
    },
    listMyHomeworks: function () { return unwrap(apiClient().get('/api/courses/my-homeworks')); },
    getMyHomework: function (homeworkId) { return unwrap(apiClient().get('/api/courses/my-homeworks/' + encodeURIComponent(homeworkId))); },
    saveHomeworkDraft: function (courseId, lessonId, body) {
      return unwrap(apiClient().put('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/homework/draft', body));
    },
    submitHomework: function (courseId, lessonId, body) {
      return unwrap(apiClient().post('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/homework/submit', body));
    },
    withdrawHomework: function (courseId, lessonId, body) {
      return unwrap(apiClient().post('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/homework/withdraw', body));
    },
    updatePeerOptOut: function (courseId, lessonId, optOut) {
      return unwrap(apiClient().patch('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/homework/peer-opt-out', { studentOptOutPeerShare: !!optOut }));
    },
    listPeerHomeworks: function (courseId, lessonId, query) {
      return unwrap(apiClient().get('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/peer-homeworks' + qs(query)));
    },
    getPeerHomework: function (courseId, lessonId, homeworkId) {
      return unwrap(apiClient().get('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/peer-homeworks/' + encodeURIComponent(homeworkId)));
    },
    uploadAttachment: uploadAttachment,
    markNotificationRead: function (notificationId) {
      return unwrap(apiClient().post('/api/notifications/' + encodeURIComponent(notificationId) + '/read', {}));
    },
    // 第三阶段：随堂弹点作业与课后问答
    getLessonExercises: function (courseId, lessonId) {
      return unwrap(apiClient().get('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/exercises'));
    },
    saveLessonExercise: function (courseId, lessonId, exerciseId, body) {
      return unwrap(apiClient().put('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/exercises/' + encodeURIComponent(exerciseId), body));
    },
    listLessonQuestions: function (courseId, lessonId, query) {
      return unwrap(apiClient().get('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/questions' + qs(query)));
    },
    createLessonQuestion: function (courseId, lessonId, body) {
      return unwrap(apiClient().post('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/questions', body));
    },
    replyLessonQuestion: function (courseId, lessonId, questionId, body) {
      return unwrap(apiClient().post('/api/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/questions/' + encodeURIComponent(questionId) + '/replies', body));
    },
    fetchMediaBuffer: async function (url) {
      var res = await global.fetch(url, { credentials: 'same-origin' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.arrayBuffer();
    },

    // 后台
    adminSearchUsers: function (query) { return unwrap(apiClient().get('/api/admin/courses/users' + qs(query))); },
    adminResolveVideoMeta: function (body) { return unwrap(apiClient().post('/api/admin/courses/video-meta', body)); },
    adminListCourses: function () { return unwrap(apiClient().get('/api/admin/courses')); },
    adminGetCourse: function (courseId) { return unwrap(apiClient().get('/api/admin/courses/' + encodeURIComponent(courseId))); },
    adminCreateCourse: function (body) { return unwrap(apiClient().post('/api/admin/courses', body)); },
    adminUpdateCourse: function (courseId, body) { return unwrap(apiClient().patch('/api/admin/courses/' + encodeURIComponent(courseId), body)); },
    adminDeleteCourse: function (courseId) { return unwrap(apiClient().del('/api/admin/courses/' + encodeURIComponent(courseId))); },
    adminAddStaff: function (courseId, body) { return unwrap(apiClient().post('/api/admin/courses/' + encodeURIComponent(courseId) + '/staff', body)); },
    adminUpdateStaff: function (courseId, staffId, body) { return unwrap(apiClient().patch('/api/admin/courses/' + encodeURIComponent(courseId) + '/staff/' + encodeURIComponent(staffId), body)); },
    adminRemoveStaff: function (courseId, staffId) { return unwrap(apiClient().del('/api/admin/courses/' + encodeURIComponent(courseId) + '/staff/' + encodeURIComponent(staffId))); },
    adminAddEnrollment: function (courseId, body) { return unwrap(apiClient().post('/api/admin/courses/' + encodeURIComponent(courseId) + '/enrollments', body)); },
    adminUpdateEnrollment: function (courseId, enrollmentId, body) { return unwrap(apiClient().patch('/api/admin/courses/' + encodeURIComponent(courseId) + '/enrollments/' + encodeURIComponent(enrollmentId), body)); },
    adminCreateChapter: function (courseId, body) { return unwrap(apiClient().post('/api/admin/courses/' + encodeURIComponent(courseId) + '/chapters', body)); },
    adminUpdateChapter: function (courseId, chapterId, body) { return unwrap(apiClient().patch('/api/admin/courses/' + encodeURIComponent(courseId) + '/chapters/' + encodeURIComponent(chapterId), body)); },
    adminDeleteChapter: function (courseId, chapterId) { return unwrap(apiClient().del('/api/admin/courses/' + encodeURIComponent(courseId) + '/chapters/' + encodeURIComponent(chapterId))); },
    adminCreateLesson: function (courseId, body) { return unwrap(apiClient().post('/api/admin/courses/' + encodeURIComponent(courseId) + '/lessons', body)); },
    adminUpdateLesson: function (courseId, lessonId, body) { return unwrap(apiClient().patch('/api/admin/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId), body)); },
    adminDeleteLesson: function (courseId, lessonId) { return unwrap(apiClient().del('/api/admin/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId))); },
    adminSetSubmissionState: function (courseId, lessonId, body) {
      return unwrap(apiClient().post('/api/admin/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/submission-state', body));
    },
    adminSetPeerShareState: function (courseId, lessonId, body) {
      return unwrap(apiClient().post('/api/admin/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/peer-share', body));
    },
    adminListHomeworks: function (query) { return unwrap(apiClient().get('/api/admin/courses/homeworks' + qs(query))); },
    adminGetHomeworkCounts: function (query) { return unwrap(apiClient().get('/api/admin/courses/homeworks/counts' + qs(query))); },
    adminGetHomework: function (homeworkId) { return unwrap(apiClient().get('/api/admin/courses/homeworks/' + encodeURIComponent(homeworkId))); },
    adminSaveTeacherDraft: function (homeworkId, body) { return unwrap(apiClient().put('/api/admin/courses/homeworks/' + encodeURIComponent(homeworkId) + '/draft', body)); },
    adminGradeHomework: function (homeworkId, body) { return unwrap(apiClient().post('/api/admin/courses/homeworks/' + encodeURIComponent(homeworkId) + '/grade', body)); },
    adminAppendErrata: function (homeworkId, body) { return unwrap(apiClient().post('/api/admin/courses/homeworks/' + encodeURIComponent(homeworkId) + '/errata', body)); },
    adminModerateHomework: function (homeworkId, body) { return unwrap(apiClient().patch('/api/admin/courses/homeworks/' + encodeURIComponent(homeworkId) + '/moderation', body)); },
    adminUploadMediaPack: function (courseId, lessonId, file, replaceLectureMarkdown) {
      var fd = new FormData();
      fd.append('file', file, (file && file.name) || 'course_pack.zip');
      if (replaceLectureMarkdown === false) fd.append('replaceLectureMarkdown', 'false');
      return unwrap(apiClient().request('/api/admin/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/media-pack', {
        method: 'POST',
        body: fd,
      }));
    },
    adminUpdateLessonTimeline: function (courseId, lessonId, body) {
      return unwrap(apiClient().put('/api/admin/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/timeline', body));
    },
    adminModerateQuestion: function (courseId, lessonId, questionId, body) {
      return unwrap(apiClient().patch('/api/admin/courses/' + encodeURIComponent(courseId) + '/lessons/' + encodeURIComponent(lessonId) + '/questions/' + encodeURIComponent(questionId), body));
    },
  };
})(window);
