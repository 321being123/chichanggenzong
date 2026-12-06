// ========== 在线课程前台 Presenter（role: presenter，0 DOM，2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §3.3、§5、§7.3。
(function (global) {
  'use strict';

  var state = {
    seq: 0,
    view: 'catalog',        // 'catalog' | 'study' | 'my-homeworks' | 'my-homework-detail'
    loading: false,
    error: '',
    courses: [],
    courseDetail: null,
    lessonDetail: null,
    lessonError: null,
    activeCourseId: null,
    activeLessonId: null,
    activeTab: 'lecture',   // 'lecture' | 'homework' | 'peers'
    highlightAttemptNo: null,
    pendingNotificationId: null,
    myHomeworks: [],
    myHomeworkDetail: null,
    peerList: [],
    peerListLoadedForLesson: null,
    peerDetail: null,
    peerLoading: false,
    peerError: '',
    draftText: '',
    draftOptOut: false,
    saving: false,
    viewedLessonKey: '',
    syllabusMobileOpen: false,
  };

  function render() {
    if (typeof global.coursesViewRender === 'function') global.coursesViewRender();
  }

  function toast(msg) {
    if (typeof global.showToast === 'function') global.showToast(msg);
  }

  function syncUrl(push) {
    if (typeof global.coursesViewSyncUrl === 'function') global.coursesViewSyncUrl(!!push);
  }

  function makeRequestId(prefix) {
    return (prefix || 'hw') + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  }

  function isLoggedIn() {
    return !!(global.username || (global.SiteAuth && global.SiteAuth.isLoggedIn && global.SiteAuth.isLoggedIn()));
  }

  async function loadCatalog() {
    var seq = ++state.seq;
    state.view = 'catalog';
    state.loading = true;
    state.error = '';
    render();
    try {
      var res = await global.CoursesApi.listCourses();
      if (seq !== state.seq) return;
      state.courses = res.items || [];
      state.loading = false;
      render();
    } catch (err) {
      if (seq !== state.seq) return;
      state.loading = false;
      state.error = err.message || '加载课程列表失败';
      render();
    }
  }

  async function openCourse(courseId, lessonId, opts) {
    var o = opts || {};
    var seq = ++state.seq;
    state.view = 'study';
    state.activeCourseId = String(courseId);
    state.activeLessonId = lessonId ? String(lessonId) : null;
    state.activeTab = o.tab || 'lecture';
    state.highlightAttemptNo = o.attemptNo ? Number(o.attemptNo) : null;
    state.pendingNotificationId = o.notificationId ? String(o.notificationId) : null;
    state.loading = true;
    state.error = '';
    state.lessonError = null;
    state.peerDetail = null;
    state.peerListLoadedForLesson = null;
    render();

    try {
      var detail = await global.CoursesApi.getCourse(courseId);
      if (seq !== state.seq) return;
      state.courseDetail = detail;
      state.loading = false;

      var targetLessonId = state.activeLessonId;
      if (!targetLessonId) {
        var chapters = detail.chapters || [];
        for (var i = 0; i < chapters.length; i++) {
          if (chapters[i].lessons && chapters[i].lessons.length) {
            targetLessonId = chapters[i].lessons[0].id;
            break;
          }
        }
      }
      if (targetLessonId) {
        await loadLesson(courseId, targetLessonId, seq, o.pushUrl !== false);
      } else {
        state.lessonDetail = null;
        if (o.pushUrl !== false) syncUrl(true);
        render();
      }
    } catch (err) {
      if (seq !== state.seq) return;
      state.loading = false;
      // 深链跳入已归档课程且带 homeworkId：自动降级到「我的作业」独立历史回看
      if (o.homeworkId && isLoggedIn()) {
        return openMyHomeworkDetail(o.homeworkId, {
          attemptNo: state.highlightAttemptNo,
          notificationId: state.pendingNotificationId,
          pushUrl: false,
        });
      }
      state.error = err.message || '加载课程详情失败';
      render();
    }
  }

  async function loadLesson(courseId, lessonId, parentSeq, pushUrl) {
    var seq = parentSeq || ++state.seq;
    state.activeCourseId = String(courseId);
    state.activeLessonId = String(lessonId);
    state.lessonDetail = null;
    state.lessonError = null;
    state.peerDetail = null;
    state.peerList = [];
    state.peerListLoadedForLesson = null;
    state.loading = true;
    render();

    try {
      var data = await global.CoursesApi.getLesson(courseId, lessonId);
      if (seq !== state.seq) return;
      state.lessonDetail = data;
      state.loading = false;
      var hw = data.myHomework;
      state.draftText = hw ? (hw.draftMarkdown || '') : '';
      state.draftOptOut = hw ? !!hw.studentOptOutPeerShare : false;

      if (pushUrl !== false) syncUrl(true);
      render();

      // 登录态首次打开某课时，幂等上报一次 view（同课时屏幕旋转/重绘绝不重复上报）
      var viewKey = String(courseId) + ':' + String(lessonId);
      if (isLoggedIn() && state.viewedLessonKey !== viewKey) {
        state.viewedLessonKey = viewKey;
        global.CoursesApi.markLessonViewed(courseId, lessonId).catch(function () {});
      }

      if (state.activeTab === 'peers' && data.permissions && data.permissions.canReadPeerHomeworks) {
        loadPeerList();
      }
    } catch (err) {
      if (seq !== state.seq) return;
      state.loading = false;
      state.lessonError = {
        status: err.status || 403,
        message: err.message || '当前无权查看该课时内容',
        payload: err.payload || {},
      };
      if (pushUrl !== false) syncUrl(true);
      render();
    }
  }

  function switchTab(tab) {
    if (['lecture', 'homework', 'peers'].indexOf(tab) < 0) return;
    state.activeTab = tab;
    state.peerDetail = null;
    syncUrl(true);
    render();
    if (tab === 'peers' && state.lessonDetail && state.lessonDetail.permissions && state.lessonDetail.permissions.canReadPeerHomeworks) {
      loadPeerList();
    }
  }

  async function toggleComplete(completed) {
    if (!state.activeCourseId || !state.activeLessonId) return;
    try {
      var res = await global.CoursesApi.toggleLessonComplete(state.activeCourseId, state.activeLessonId, completed);
      if (state.lessonDetail) {
        state.lessonDetail.progress = Object.assign({}, state.lessonDetail.progress, res);
      }
      toast(completed ? '已标记本节学完' : '已取消完课标记');
      render();
    } catch (err) {
      toast(err.message || '更新进度失败');
    }
  }

  async function saveDraft(markdown, optOut) {
    if (!state.activeCourseId || !state.activeLessonId || state.saving) return;
    var hw = state.lessonDetail && state.lessonDetail.myHomework;
    var expectedRev = hw ? Number(hw.studentRevision || 0) : 0;
    state.saving = true;
    render();
    try {
      var res = await global.CoursesApi.saveHomeworkDraft(state.activeCourseId, state.activeLessonId, {
        expectedStudentRevision: expectedRev,
        draftMarkdown: markdown,
        studentOptOutPeerShare: !!optOut,
      });
      if (state.lessonDetail) state.lessonDetail.myHomework = res.homework;
      state.draftText = res.homework ? (res.homework.draftMarkdown || '') : markdown;
      state.draftOptOut = res.homework ? !!res.homework.studentOptOutPeerShare : !!optOut;
      toast('作业草稿已保存');
    } catch (err) {
      toast(err.message || '保存草稿失败');
    } finally {
      state.saving = false;
      render();
    }
  }

  async function submitHomework(markdown, optOut) {
    if (!state.activeCourseId || !state.activeLessonId || state.saving) return;
    var content = String(markdown || '').trim();
    if (!content) {
      toast('请先填写作业内容再提交');
      return;
    }
    var hw = state.lessonDetail && state.lessonDetail.myHomework;
    var expectedRev = hw ? Number(hw.studentRevision || 0) : 0;
    state.saving = true;
    render();
    try {
      var res = await global.CoursesApi.submitHomework(state.activeCourseId, state.activeLessonId, {
        clientRequestId: makeRequestId('sub'),
        expectedStudentRevision: expectedRev,
        contentMarkdown: content,
        studentOptOutPeerShare: !!optOut,
      });
      if (state.lessonDetail) state.lessonDetail.myHomework = res.homework;
      state.draftText = '';
      state.draftOptOut = res.homework ? !!res.homework.studentOptOutPeerShare : !!optOut;
      toast('作业第 ' + res.attemptNo + ' 轮已提交，等待老师批改');
    } catch (err) {
      toast(err.message || '提交作业失败');
    } finally {
      state.saving = false;
      render();
    }
  }

  async function withdrawHomework() {
    if (!state.activeCourseId || !state.activeLessonId || state.saving) return;
    var hw = state.lessonDetail && state.lessonDetail.myHomework;
    if (!hw || hw.status !== 'submitted' || !hw.activeAttemptNo) return;
    state.saving = true;
    render();
    try {
      var res = await global.CoursesApi.withdrawHomework(state.activeCourseId, state.activeLessonId, {
        targetAttemptNo: hw.activeAttemptNo,
        expectedStudentRevision: hw.studentRevision,
      });
      if (state.lessonDetail) state.lessonDetail.myHomework = res.homework;
      state.draftText = res.homework ? (res.homework.draftMarkdown || '') : '';
      toast('已撤回第 ' + res.withdrawnAttemptNo + ' 轮提交，内容已回填草稿');
    } catch (err) {
      toast(err.message || '撤回失败');
    } finally {
      state.saving = false;
      render();
    }
  }

  async function togglePeerOptOut(optOut, courseId, lessonId) {
    var cid = courseId || state.activeCourseId;
    var lid = lessonId || state.activeLessonId;
    if (!cid || !lid) return;
    try {
      var res = await global.CoursesApi.updatePeerOptOut(cid, lid, optOut);
      if (state.lessonDetail && state.lessonDetail.myHomework) {
        state.lessonDetail.myHomework.studentOptOutPeerShare = res.studentOptOutPeerShare;
        state.lessonDetail.myHomework.teacherHiddenFromPeers = res.teacherHiddenFromPeers;
      }
      if (state.myHomeworkDetail && state.myHomeworkDetail.homework) {
        state.myHomeworkDetail.homework.studentOptOutPeerShare = res.studentOptOutPeerShare;
        state.myHomeworkDetail.homework.teacherHiddenFromPeers = res.teacherHiddenFromPeers;
      }
      state.draftOptOut = res.studentOptOutPeerShare;
      toast(optOut ? '已设为不参与完结互看' : '已恢复允许参与完结互看');
      render();
    } catch (err) {
      toast(err.message || '更新分享偏好失败');
    }
  }

  async function loadPeerList() {
    if (!state.activeCourseId || !state.activeLessonId) return;
    var key = state.activeCourseId + ':' + state.activeLessonId;
    if (state.peerListLoadedForLesson === key && !state.peerError) return;
    state.peerLoading = true;
    state.peerError = '';
    render();
    try {
      var res = await global.CoursesApi.listPeerHomeworks(state.activeCourseId, state.activeLessonId);
      state.peerList = res.items || [];
      state.peerListLoadedForLesson = key;
      state.peerLoading = false;
      render();
    } catch (err) {
      state.peerLoading = false;
      state.peerError = err.message || '加载同学互看列表失败';
      render();
    }
  }

  async function openPeerDetail(homeworkId) {
    if (!state.activeCourseId || !state.activeLessonId) return;
    state.peerLoading = true;
    state.peerError = '';
    render();
    try {
      var res = await global.CoursesApi.getPeerHomework(state.activeCourseId, state.activeLessonId, homeworkId);
      state.peerDetail = res.homework || null;
      state.peerLoading = false;
      render();
    } catch (err) {
      state.peerLoading = false;
      toast(err.message || '加载该篇作业失败');
      render();
    }
  }

  async function loadMyHomeworks() {
    var seq = ++state.seq;
    state.view = 'my-homeworks';
    state.loading = true;
    state.error = '';
    syncUrl(true);
    render();
    try {
      var res = await global.CoursesApi.listMyHomeworks();
      if (seq !== state.seq) return;
      state.myHomeworks = res.items || [];
      state.loading = false;
      render();
    } catch (err) {
      if (seq !== state.seq) return;
      state.loading = false;
      state.error = err.message || '加载我的作业失败';
      render();
    }
  }

  async function openMyHomeworkDetail(homeworkId, opts) {
    var o = opts || {};
    var seq = ++state.seq;
    state.view = 'my-homework-detail';
    state.loading = true;
    state.error = '';
    state.highlightAttemptNo = o.attemptNo ? Number(o.attemptNo) : null;
    state.pendingNotificationId = o.notificationId ? String(o.notificationId) : null;
    if (o.pushUrl !== false) syncUrl(true);
    render();
    try {
      var res = await global.CoursesApi.getMyHomework(homeworkId);
      if (seq !== state.seq) return;
      state.myHomeworkDetail = res;
      state.loading = false;
      render();
    } catch (err) {
      if (seq !== state.seq) return;
      state.loading = false;
      state.error = err.message || '加载作业历史详情失败';
      render();
    }
  }

  // 目标轮次评语 DOM 实际渲染并高亮后才回标通知已读（§5.3）
  function confirmNotificationRendered(attemptNo) {
    if (!state.pendingNotificationId) return;
    if (state.highlightAttemptNo && Number(attemptNo) !== Number(state.highlightAttemptNo)) return;
    var nid = state.pendingNotificationId;
    state.pendingNotificationId = null;
    global.CoursesApi.markNotificationRead(nid).then(function () {
      if (global.AppNotifications && typeof global.AppNotifications.refresh === 'function') {
        global.AppNotifications.refresh();
      }
    }).catch(function () {});
  }

  function enterFromUrl() {
    var params = new URLSearchParams(global.location.search);
    var sub = params.get('sub');
    var courseId = params.get('course');
    var lessonId = params.get('lesson');
    var homeworkId = params.get('homework');
    var tab = params.get('tab') || 'lecture';
    var attemptNo = params.get('attempt');
    var notificationId = params.get('notification');

    if (sub === 'my-homeworks') {
      if (homeworkId) {
        return openMyHomeworkDetail(homeworkId, { attemptNo: attemptNo, notificationId: notificationId, pushUrl: false });
      }
      return loadMyHomeworks();
    }
    if (courseId) {
      return openCourse(courseId, lessonId, {
        tab: tab,
        attemptNo: attemptNo,
        notificationId: notificationId,
        homeworkId: homeworkId,
        pushUrl: false,
      });
    }
    return loadCatalog();
  }

  global.CoursesPresenter = {
    state: state,
    enterFromUrl: enterFromUrl,
    loadCatalog: loadCatalog,
    openCourse: openCourse,
    loadLesson: loadLesson,
    switchTab: switchTab,
    toggleComplete: toggleComplete,
    saveDraft: saveDraft,
    submitHomework: submitHomework,
    withdrawHomework: withdrawHomework,
    togglePeerOptOut: togglePeerOptOut,
    loadPeerList: loadPeerList,
    openPeerDetail: openPeerDetail,
    loadMyHomeworks: loadMyHomeworks,
    openMyHomeworkDetail: openMyHomeworkDetail,
    confirmNotificationRendered: confirmNotificationRendered,
  };
})(window);
