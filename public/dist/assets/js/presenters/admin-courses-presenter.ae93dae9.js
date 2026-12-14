// ========== 在线课程后台管理与批改工作台 Presenter（role: presenter，0 DOM，2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §6.1、§7.2(2)、§7.3。
(function (global) {
  'use strict';

  var state = {
    sub: 'manage',              // 'manage' | 'grading'
    pendingEntrySub: null,
    capabilities: { adminAll: false, canManageAny: false, canGradeAny: false },
    courses: [],
    selectedCourseId: null,
    courseDetail: null,
    courseSettingsExpanded: false,
    editingLessonId: null,
    lessonEditor: null,         // 页内课时编辑器状态：{ courseId, chapterId, chapterTitle, lessonId, lesson, lectureMarkdown, assignmentPromptMd }
    // 批改工作台
    gradingCourseFilter: '',
    gradingStatusFilter: 'submitted',
    workbenchCounts: { submitted: 0, needs_revision: 0, passed: 0, total: 0 },
    workbenchItems: [],
    selectedHomeworkId: null,
    homeworkDetail: null,
    nextPendingHomeworkId: null,
    highlightAttemptNo: null,
    pendingNotificationId: null,
    teacherDraftMd: '',
    teacherDraftResult: 'pass',
    loading: false,
    saving: false,
    error: '',
  };

  function render() {
    if (typeof global.adminCoursesViewRender === 'function') global.adminCoursesViewRender();
  }

  function toast(msg) {
    if (typeof global.showToast === 'function') global.showToast(msg);
  }

  function makeReqId(prefix) {
    return (prefix || 'rev') + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  }

  function preparePendingGrading() {
    state.pendingEntrySub = 'grading';
    state.lessonEditor = null;
    state.editingLessonId = null;
    state.gradingCourseFilter = '';
    state.gradingStatusFilter = 'submitted';
    state.selectedHomeworkId = null;
    state.homeworkDetail = null;
  }

  async function initFromUrl() {
    var params = new URLSearchParams(global.location.search);
    var forcedSub = state.pendingEntrySub;
    state.pendingEntrySub = null;
    var urlSub = forcedSub || params.get('sub');
    if (forcedSub === 'grading') {
      state.gradingCourseFilter = '';
      state.gradingStatusFilter = 'submitted';
      state.selectedHomeworkId = null;
      state.homeworkDetail = null;
    }
    var urlHomework = params.get('homework');
    var urlAttempt = params.get('attempt');
    var urlNotif = params.get('notification');
    state.highlightAttemptNo = urlAttempt ? Number(urlAttempt) : null;
    state.pendingNotificationId = urlNotif ? String(urlNotif) : null;

    state.loading = true;
    state.error = '';
    render();
    try {
      var res = await global.CoursesApi.adminListCourses();
      state.courses = res.items || [];
      state.capabilities = res.capabilities || { adminAll: false, canManageAny: false, canGradeAny: false };
      state.loading = false;

      if (urlSub === 'grading' && state.capabilities.canGradeAny) {
        state.sub = 'grading';
      } else if (!state.capabilities.canManageAny && state.capabilities.canGradeAny) {
        state.sub = 'grading';
      } else {
        state.sub = 'manage';
      }

      if (state.sub === 'grading') {
        await loadWorkbench(urlHomework || null);
      } else if (state.courses.length) {
        var firstManage = state.courses.find(function (c) { return c.canManage; }) || state.courses[0];
        if (firstManage && firstManage.canManage) {
          await selectCourse(firstManage.id);
        } else {
          render();
        }
      } else {
        render();
      }
    } catch (err) {
      state.loading = false;
      state.error = err.message || '加载在线课程后台失败';
      render();
    }
  }

  async function switchSub(sub) {
    if (sub === 'manage' && !state.capabilities.canManageAny) return;
    if (sub === 'grading' && !state.capabilities.canGradeAny) return;
    state.sub = sub;
    state.lessonEditor = null;
    state.editingLessonId = null;
    render();
    if (sub === 'grading') {
      await loadWorkbench(state.selectedHomeworkId);
    } else if (state.selectedCourseId) {
      await selectCourse(state.selectedCourseId);
    } else if (state.courses.length) {
      var firstManage = state.courses.find(function (c) { return c.canManage; });
      if (firstManage) await selectCourse(firstManage.id);
    }
  }

  async function refreshCourses() {
    var res = await global.CoursesApi.adminListCourses();
    state.courses = res.items || [];
    state.capabilities = res.capabilities || state.capabilities;
  }

  async function selectCourse(courseId) {
    var switching = String(state.selectedCourseId || '') !== String(courseId || '');
    state.selectedCourseId = String(courseId);
    if (switching) state.courseSettingsExpanded = false;
    state.editingLessonId = null;
    state.lessonEditor = null;
    state.loading = true;
    state.error = '';
    render();
    try {
      state.courseDetail = await global.CoursesApi.adminGetCourse(courseId);
      state.loading = false;
      render();
    } catch (err) {
      state.loading = false;
      state.error = err.message || '加载课程详情失败';
      render();
    }
  }

  function toggleCourseSettings(force) {
    state.courseSettingsExpanded = typeof force === 'boolean' ? force : !state.courseSettingsExpanded;
    render();
  }

  async function createCourse(payload) {
    state.saving = true;
    render();
    try {
      var res = await global.CoursesApi.adminCreateCourse(payload);
      await refreshCourses();
      toast('课程已创建');
      state.saving = false;
      await selectCourse(res.course.id);
    } catch (err) {
      state.saving = false;
      toast(err.message || '创建课程失败');
      render();
    }
  }

  async function updateCourse(courseId, payload) {
    state.saving = true;
    render();
    try {
      await global.CoursesApi.adminUpdateCourse(courseId, payload);
      state.courseSettingsExpanded = false;
      await refreshCourses();
      await selectCourse(courseId);
      toast('课程设置已更新');
    } catch (err) {
      toast(err.message || '更新课程失败');
    } finally {
      state.saving = false;
      render();
    }
  }

  async function deleteCourse(courseId) {
    try {
      await global.CoursesApi.adminDeleteCourse(courseId);
      state.selectedCourseId = null;
      state.courseDetail = null;
      await refreshCourses();
      toast('课程已删除');
      render();
    } catch (err) {
      toast(err.message || '删除失败');
    }
  }

  async function createChapter(courseId, title) {
    try {
      await global.CoursesApi.adminCreateChapter(courseId, { title: title, status: 'published' });
      await selectCourse(courseId);
      toast('章节已添加');
    } catch (err) {
      toast(err.message || '添加章节失败');
    }
  }

  async function updateChapter(courseId, chapterId, payload) {
    state.saving = true;
    render();
    try {
      await global.CoursesApi.adminUpdateChapter(courseId, chapterId, payload);
      await selectCourse(courseId);
      toast('章节已更新');
    } catch (err) {
      toast(err.message || '更新章节失败');
    } finally {
      state.saving = false;
      render();
    }
  }

  async function deleteChapter(courseId, chapterId) {
    try {
      await global.CoursesApi.adminDeleteChapter(courseId, chapterId);
      await selectCourse(courseId);
      toast('章节已删除');
    } catch (err) {
      toast(err.message || '删除章节失败');
    }
  }

  function openLessonEditor(courseId, chapterId, lesson) {
    var detail = state.courseDetail;
    var chapterTitle = '';
    if (detail && Array.isArray(detail.chapters)) {
      var ch = detail.chapters.find(function (item) { return String(item.id) === String(chapterId); });
      if (ch) chapterTitle = ch.title || '';
    }
    var isEdit = !!lesson;
    state.editingLessonId = isEdit ? String(lesson.id) : 'new';
    state.lessonEditor = {
      courseId: String(courseId),
      chapterId: String(isEdit ? lesson.chapterId : chapterId),
      chapterTitle: chapterTitle,
      lessonId: isEdit ? String(lesson.id) : null,
      title: isEdit ? (lesson.title || '') : '',
      status: isEdit ? (lesson.status || 'draft') : 'draft',
      isFreePreview: !!(isEdit && lesson.isFreePreview),
      videoInput: isEdit && lesson.videoBvid ? lesson.videoBvid : '',
      videoPage: isEdit ? (lesson.videoPage || 1) : 1,
      videoStartSec: isEdit ? (lesson.videoStartSec || 0) : 0,
      videoDurationLabel: isEdit ? (lesson.videoDurationLabel || '') : '',
      durationAutoFilled: !isEdit || !(lesson && lesson.videoDurationLabel),
      videoMetaStatus: '',
      videoMetaMessage: '',
      deliveryMode: isEdit ? (lesson.deliveryMode || 'bilibili') : 'bilibili',
      hasMediaPack: isEdit ? Boolean(lesson.hasMediaPack) : false,
      mediaUpdatedAt: isEdit ? (lesson.mediaUpdatedAt || null) : null,
      assignmentMode: isEdit ? (lesson.assignmentMode || 'none') : 'none',
      contentTab: 'lecture',
      lectureMarkdown: isEdit ? (lesson.lectureMarkdown || '') : '',
      assignmentPromptMd: isEdit ? (lesson.assignmentPromptMd || '') : '',
    };
    render();
  }

  function closeLessonEditor() {
    state.lessonEditor = null;
    state.editingLessonId = null;
    render();
  }

  async function searchUsers(keyword) {
    var res = await global.CoursesApi.adminSearchUsers({ q: String(keyword || '').trim(), limit: 20 });
    return (res && Array.isArray(res.items)) ? res.items : [];
  }

  async function resolveVideoMeta(payload) {
    return global.CoursesApi.adminResolveVideoMeta(payload);
  }

  async function uploadMediaPack(courseId, lessonId, file, replaceLectureMarkdown) {
    if (!courseId || !lessonId || !file) return null;
    state.saving = true;
    render();
    try {
      var res = await global.CoursesApi.adminUploadMediaPack(courseId, lessonId, file, replaceLectureMarkdown);
      toast('课程包已上传：' + (res.slideCount || 0) + ' 页 2K PPT · ' + (res.segmentCount || 0) + ' 段 10s 音频' + (res.exerciseCount ? (' · ' + res.exerciseCount + ' 道随堂题') : ''));
      await refreshCourses();
      await selectCourse(courseId);
      // 刷新当前打开的课时编辑器状态
      if (state.lessonEditor && String(state.lessonEditor.lessonId) === String(lessonId) && state.courseDetail) {
        var updatedLesson = null;
        (state.courseDetail.chapters || []).forEach(function (ch) {
          (ch.lessons || []).forEach(function (l) {
            if (String(l.id) === String(lessonId)) updatedLesson = l;
          });
        });
        if (updatedLesson) {
          openLessonEditor(courseId, updatedLesson.chapterId, updatedLesson);
        }
      }
      return res;
    } catch (err) {
      toast(err.message || '上传课程包失败');
      return null;
    } finally {
      state.saving = false;
      render();
    }
  }

  async function saveLesson(courseId, lessonId, payload) {
    state.saving = true;
    render();
    try {
      if (lessonId) {
        await global.CoursesApi.adminUpdateLesson(courseId, lessonId, payload);
        toast('课时已保存');
      } else {
        await global.CoursesApi.adminCreateLesson(courseId, payload);
        toast('课时已创建');
      }
      state.editingLessonId = null;
      state.lessonEditor = null;
      await refreshCourses();
      await selectCourse(courseId);
    } catch (err) {
      toast(err.message || '保存课时失败');
    } finally {
      state.saving = false;
      render();
    }
  }

  async function deleteLesson(courseId, lessonId) {
    try {
      await global.CoursesApi.adminDeleteLesson(courseId, lessonId);
      await refreshCourses();
      await selectCourse(courseId);
      toast('课时已删除');
    } catch (err) {
      toast(err.message || '删除课时失败');
    }
  }

  async function setSubmissionState(courseId, lessonId, submissionState, allowRevisionAfterClose) {
    try {
      await global.CoursesApi.adminSetSubmissionState(courseId, lessonId, {
        submissionState: submissionState,
        allowRevisionAfterClose: !!allowRevisionAfterClose,
      });
      await selectCourse(courseId);
      toast(submissionState === 'closed' ? '已截止本节作业收件' : '已重新开放本节作业收件');
    } catch (err) {
      toast(err.message || '切换收件状态失败');
    }
  }

  async function setPeerShareState(courseId, lessonId, peerShareState, overrideOpts) {
    var payload = Object.assign({ peerShareState: peerShareState }, overrideOpts || {});
    try {
      await global.CoursesApi.adminSetPeerShareState(courseId, lessonId, payload);
      await selectCourse(courseId);
      toast(peerShareState === 'shared' ? '已开放同课同学作业互看' : '已将本节作业切回私密');
    } catch (err) {
      if (err.payload && err.payload.canOverrideUnfinishedRevision) {
        return { needsOverrideConfirm: true, payload: err.payload, message: err.message };
      }
      toast(err.message || '切换互看状态失败');
    }
    return { needsOverrideConfirm: false };
  }

  async function addStaff(courseId, username, staffRole) {
    try {
      await global.CoursesApi.adminAddStaff(courseId, { username: username, staffRole: staffRole, notifyOnSubmit: true });
      await selectCourse(courseId);
      toast('已添加课程工作人员');
    } catch (err) {
      toast(err.message || '添加工作人员失败');
    }
  }

  async function removeStaff(courseId, staffId) {
    try {
      await global.CoursesApi.adminRemoveStaff(courseId, staffId);
      await selectCourse(courseId);
      toast('已移除课程工作人员');
    } catch (err) {
      toast(err.message || '移除失败');
    }
  }

  async function addEnrollment(courseId, username, expiresAt, note) {
    try {
      await global.CoursesApi.adminAddEnrollment(courseId, {
        username: username,
        expiresAt: expiresAt || null,
        note: note || '',
      });
      await selectCourse(courseId);
      toast('已加入白名单');
    } catch (err) {
      toast(err.message || '加入白名单失败');
    }
  }

  async function updateEnrollmentStatus(courseId, enrollmentId, status) {
    try {
      await global.CoursesApi.adminUpdateEnrollment(courseId, enrollmentId, { status: status });
      await selectCourse(courseId);
      toast(status === 'active' ? '已恢复白名单授权' : '已撤回白名单授权');
    } catch (err) {
      toast(err.message || '更新白名单失败');
    }
  }

  // ---------- 作业批改工作台 ----------

  async function loadWorkbench(selectHomeworkId) {
    state.loading = true;
    state.error = '';
    render();
    try {
      var res = await global.CoursesApi.adminListHomeworks({
        courseId: state.gradingCourseFilter || undefined,
        status: state.gradingStatusFilter || 'submitted',
      });
      state.workbenchItems = res.items || [];
      state.workbenchCounts = res.counts || { submitted: 0, needs_revision: 0, passed: 0, total: 0 };
      state.loading = false;

      var targetId = selectHomeworkId || (state.workbenchItems[0] && state.workbenchItems[0].id) || null;
      if (targetId) {
        await openHomework(targetId);
      } else {
        state.selectedHomeworkId = null;
        state.homeworkDetail = null;
        render();
      }
    } catch (err) {
      state.loading = false;
      state.error = err.message || '加载批改工作台失败';
      render();
    }
  }

  async function openHomework(homeworkId) {
    state.selectedHomeworkId = String(homeworkId);
    state.loading = true;
    render();
    try {
      var res = await global.CoursesApi.adminGetHomework(homeworkId);
      state.homeworkDetail = res.homework;
      state.nextPendingHomeworkId = res.nextPendingHomeworkId || null;
      state.teacherDraftMd = res.homework.teacherDraftMd || '';
      state.teacherDraftResult = res.homework.teacherDraftResult || 'pass';
      state.loading = false;
      render();

      if (state.pendingNotificationId) {
        var nid = state.pendingNotificationId;
        state.pendingNotificationId = null;
        global.CoursesApi.markNotificationRead(nid).catch(function () {});
      }
    } catch (err) {
      state.loading = false;
      toast(err.message || '加载作业详情失败');
      render();
    }
  }

  async function saveTeacherDraft(markdown, result) {
    var hw = state.homeworkDetail;
    if (!hw || hw.status !== 'submitted' || !hw.activeAttemptNo || state.saving) return;
    state.saving = true;
    render();
    try {
      var res = await global.CoursesApi.adminSaveTeacherDraft(hw.id, {
        targetAttemptNo: hw.activeAttemptNo,
        expectedTeacherDraftRevision: hw.teacherDraftRevision,
        teacherDraftMd: markdown,
        teacherDraftResult: result || null,
      });
      hw.teacherDraftRevision = res.teacherDraftRevision;
      hw.teacherDraftMd = res.teacherDraftMd;
      hw.teacherDraftResult = res.teacherDraftResult;
      hw.teacherDraftAttemptNo = res.teacherDraftAttemptNo;
      state.teacherDraftMd = res.teacherDraftMd;
      toast('批改草稿已保存（已锁定学员撤回）');
    } catch (err) {
      toast(err.message || '保存批改草稿失败');
    } finally {
      state.saving = false;
      render();
    }
  }

  async function publishGrade(markdown, result, goNext) {
    var hw = state.homeworkDetail;
    if (!hw || hw.status !== 'submitted' || !hw.activeAttemptNo || state.saving) return;
    var content = String(markdown || '').trim();
    if (!content) {
      toast('请填写批改评语');
      return;
    }
    state.saving = true;
    render();
    try {
      var res = await global.CoursesApi.adminGradeHomework(hw.id, {
        targetAttemptNo: hw.activeAttemptNo,
        expectedTeacherDraftRevision: hw.teacherDraftRevision,
        reviewClientRequestId: makeReqId('grade'),
        reviewResult: result,
        reviewMarkdown: content,
      });
      toast('批改已发布并通知学员');
      state.saving = false;
      if (typeof global.adminLoadWorkbenchBadges === 'function') global.adminLoadWorkbenchBadges();
      if (goNext && res.nextPendingHomeworkId) {
        await loadWorkbench(res.nextPendingHomeworkId);
      } else {
        await loadWorkbench(hw.id);
      }
    } catch (err) {
      state.saving = false;
      toast(err.message || '发布批改失败');
      render();
    }
  }

  async function appendErrata(attemptNo, expectedLatestVersion, reviewResult, reviewMarkdown) {
    var hw = state.homeworkDetail;
    if (!hw || state.saving) return;
    state.saving = true;
    render();
    try {
      await global.CoursesApi.adminAppendErrata(hw.id, {
        targetAttemptNo: attemptNo,
        expectedLatestReviewVersion: expectedLatestVersion,
        reviewClientRequestId: makeReqId('errata'),
        reviewResult: reviewResult,
        reviewMarkdown: reviewMarkdown,
        notifyStudent: true,
      });
      toast('评语勘误版本已追加发布');
      state.saving = false;
      await openHomework(hw.id);
    } catch (err) {
      state.saving = false;
      toast(err.message || '追加勘误失败');
      render();
    }
  }

  async function moderateHomework(patch) {
    var hw = state.homeworkDetail;
    if (!hw) return;
    try {
      var res = await global.CoursesApi.adminModerateHomework(hw.id, patch);
      hw.teacherHiddenFromPeers = res.teacherHiddenFromPeers;
      hw.allowSubmitAfterPeerView = res.allowSubmitAfterPeerView;
      toast('作业管控设置已更新');
      render();
    } catch (err) {
      toast(err.message || '更新失败');
    }
  }

  global.AdminCoursesPresenter = {
    state: state,
    initFromUrl: initFromUrl,
    preparePendingGrading: preparePendingGrading,
    switchSub: switchSub,
    selectCourse: selectCourse,
    toggleCourseSettings: toggleCourseSettings,
    createCourse: createCourse,
    updateCourse: updateCourse,
    deleteCourse: deleteCourse,
    createChapter: createChapter,
    updateChapter: updateChapter,
    deleteChapter: deleteChapter,
    openLessonEditor: openLessonEditor,
    closeLessonEditor: closeLessonEditor,
    searchUsers: searchUsers,
    resolveVideoMeta: resolveVideoMeta,
    uploadMediaPack: uploadMediaPack,
    saveLesson: saveLesson,
    deleteLesson: deleteLesson,
    setSubmissionState: setSubmissionState,
    setPeerShareState: setPeerShareState,
    addStaff: addStaff,
    removeStaff: removeStaff,
    addEnrollment: addEnrollment,
    updateEnrollmentStatus: updateEnrollmentStatus,
    loadWorkbench: loadWorkbench,
    openHomework: openHomework,
    saveTeacherDraft: saveTeacherDraft,
    publishGrade: publishGrade,
    appendErrata: appendErrata,
    moderateHomework: moderateHomework,
  };
})(window);
