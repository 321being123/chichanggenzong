// ========== 在线课程前台 View（role: view，0 网络，零内联事件/样式，2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §3.2、§5.2、§7.3。
(function (global) {
  'use strict';

  var activeEditor = null;
  var activeEditorKey = '';
  var apRuntime = {
    lessonKey: '',
    audioEl: null,
    mediaSource: null,
    sourceBuffer: null,
    appendQueue: [],
    isAppending: false,
    loadedSegs: new Set(),
    inFlightSegs: new Set(),
    totalFetchedBytes: 0,
    currentSlideIdx: 1,
    audioSlideIdx: 1,
    autoSync: true,
    autoPauseEx: true,
    triggeredExIds: new Set(),
    transcriptKeyword: '',
    modalOpen: false,
  };

  var exDrawer = {
    open: false,
    activeExId: null,
    wasPlaying: false,
    editor: null,
    editorSeq: 0,
    draftCache: {},
    fabEl: null,
    drawerEl: null,
    keyBound: false,
    getAnswerFn: null,
  };

  function destroyDrawerEditor() {
    exDrawer.editorSeq++;
    if (exDrawer.editor) {
      try { exDrawer.editor.destroy(); } catch (_) {}
      exDrawer.editor = null;
    }
  }

  function cacheActiveDrawerDraft() {
    if (exDrawer.activeExId && typeof exDrawer.getAnswerFn === 'function') {
      try {
        exDrawer.draftCache[exDrawer.activeExId] = exDrawer.getAnswerFn();
      } catch (_) {}
    }
  }

  function closeExerciseDrawer(resumeIfAuto) {
    cacheActiveDrawerDraft();
    exDrawer.open = false;
    apRuntime.modalOpen = false;
    if (exDrawer.drawerEl) exDrawer.drawerEl.hidden = true;
    if (exDrawer.fabEl) exDrawer.fabEl.setAttribute('aria-expanded', 'false');
    if (resumeIfAuto && exDrawer.wasPlaying && apRuntime.audioEl) {
      exDrawer.wasPlaying = false;
      apRuntime.audioEl.play().catch(function () {});
    }
  }

  function destroyExerciseDrawer() {
    destroyDrawerEditor();
    exDrawer.open = false;
    exDrawer.activeExId = null;
    exDrawer.wasPlaying = false;
    exDrawer.draftCache = {};
    exDrawer.getAnswerFn = null;
    apRuntime.modalOpen = false;
    if (exDrawer.drawerEl) {
      try { exDrawer.drawerEl.remove(); } catch (_) {}
      exDrawer.drawerEl = null;
    }
    if (exDrawer.fabEl) {
      try { exDrawer.fabEl.remove(); } catch (_) {}
      exDrawer.fabEl = null;
    }
  }

  function fmtSec(sec) {
    var s = Math.max(0, Math.floor(Number(sec) || 0));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
  }

  function destroyAudioPptRuntime() {
    if (apRuntime.audioEl) {
      try { apRuntime.audioEl.pause(); } catch (_) {}
      try {
        if (apRuntime.audioEl.src && apRuntime.audioEl.src.indexOf('blob:') === 0) {
          URL.revokeObjectURL(apRuntime.audioEl.src);
        }
      } catch (_) {}
      apRuntime.audioEl.src = '';
    }
    apRuntime.lessonKey = '';
    apRuntime.audioEl = null;
    apRuntime.mediaSource = null;
    apRuntime.sourceBuffer = null;
    apRuntime.appendQueue = [];
    apRuntime.isAppending = false;
    apRuntime.loadedSegs = new Set();
    apRuntime.inFlightSegs = new Set();
    apRuntime.totalFetchedBytes = 0;
    apRuntime.currentSlideIdx = 1;
    apRuntime.audioSlideIdx = 1;
    apRuntime.autoSync = true;
    apRuntime.triggeredExIds = new Set();
    apRuntime.modalOpen = false;
    destroyExerciseDrawer();
  }

  function esc(v) {
    if (typeof global.escapeHtml === 'function') return global.escapeHtml(String(v == null ? '' : v));
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtTime(iso) {
    if (!iso) return '';
    if (global.CoreDate && global.CoreDate.dateTimeInZone) {
      var t = global.CoreDate.dateTimeInZone(iso, 'Asia/Shanghai');
      if (t) return t;
    }
    return String(iso).replace('T', ' ').slice(0, 16);
  }

  function accessBadge(level) {
    if (level === 'public') return '<span class="crs-badge crs-badge--public">公开免费</span>';
    if (level === 'login') return '<span class="crs-badge crs-badge--login">登录免费</span>';
    if (level === 'paid_member') return '<span class="crs-badge crs-badge--paid">社群会员专享</span>';
    if (level === 'enrolled_only') return '<span class="crs-badge crs-badge--enrolled">指定学员专享</span>';
    return '';
  }

  function hwStatusBadge(status, gradeLevel) {
    if (status === 'passed') {
      return gradeLevel === 'excellent'
        ? '<span class="crs-badge crs-badge--excellent">🌟 优秀通过</span>'
        : '<span class="crs-badge crs-badge--pass">✓ 合格通过</span>';
    }
    if (status === 'needs_revision') return '<span class="crs-badge crs-badge--revision">↩ 待订正重交</span>';
    if (status === 'submitted') return '<span class="crs-badge crs-badge--submitted">待老师批改</span>';
    if (status === 'draft') return '<span class="crs-badge" title="已保存作业草稿，尚未正式提交">作业未提交</span>';
    return '';
  }

  function apPlayIconSvg(isPlaying) {
    if (isPlaying) {
      return '<svg class="crs-ap-play-ico" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">'
        + '<rect x="6.5" y="5" width="4" height="14" rx="1"/>'
        + '<rect x="13.5" y="5" width="4" height="14" rx="1"/>'
        + '</svg>';
    }
    return '<svg class="crs-ap-play-ico" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">'
      + '<path d="M8 5.5v13l11-6.5z"/>'
      + '</svg>';
  }

  function reviewResultBadge(result) {
    if (result === 'excellent') return '<span class="crs-badge crs-badge--excellent">🌟 优秀通过</span>';
    if (result === 'pass') return '<span class="crs-badge crs-badge--pass">✓ 合格通过</span>';
    if (result === 'needs_revision') return '<span class="crs-badge crs-badge--revision">↩ 打回订正重交</span>';
    return '';
  }

  function destroyEditor() {
    if (activeEditor) {
      try { activeEditor.destroy(); } catch (_) {}
      activeEditor = null;
      activeEditorKey = '';
    }
  }

  function isLoggedIn() {
    return !!(global.username || (global.SiteAuth && global.SiteAuth.isLoggedIn && global.SiteAuth.isLoggedIn()));
  }

  function headerBarHtml(state) {
    var logged = isLoggedIn();
    var html = '<div class="crs-header-bar">';
    html += '<div><h2 class="crs-header-title">在线课程</h2>'
      + '<p class="crs-header-sub">结构化录播教学 · 深度图文讲义 · 课后实操与多轮批改 · 结业同学互看</p></div>';
    html += '<div class="crs-nav-pills">';
    html += '<button type="button" class="crs-pill-btn' + (state.view === 'catalog' ? ' active' : '') + '" data-crs-act="catalog">课程大厅</button>';
    if (logged) {
      html += '<button type="button" class="crs-pill-btn' + (state.view === 'my-homeworks' || state.view === 'my-homework-detail' ? ' active' : '') + '" data-crs-act="my-homeworks">我的作业</button>';
    }
    html += '</div></div>';
    return html;
  }

  function catalogHtml(state) {
    if (state.loading) return '<div class="crs-card"><div class="crs-empty">正在加载课程列表…</div></div>';
    if (state.error) return '<div class="crs-card"><div class="crs-empty">' + esc(state.error) + '</div></div>';
    if (!state.courses.length) return '<div class="crs-card"><div class="crs-empty">暂未发布在线课程，敬请期待。</div></div>';

    var html = '<div class="crs-grid">';
    state.courses.forEach(function (c) {
      html += '<article class="crs-course-card">';
      html += '<div class="crs-course-card-body">';
      html += '<div class="crs-badges">' + accessBadge(c.accessLevel);
      if (c.previewCount > 0 && !c.hasAccess) html += '<span class="crs-badge">含 ' + c.previewCount + ' 节免费试看</span>';
      if (c.hasAccess) html += '<span class="crs-badge crs-badge--pass">已开通学习</span>';
      html += '</div>';
      html += '<h3 class="crs-course-card-title">' + esc(c.title) + '</h3>';
      if (c.summary) html += '<p class="crs-course-card-summary">' + esc(c.summary) + '</p>';
      html += '</div>';
      html += '<div class="crs-course-card-footer">';
      html += '<span class="crs-lesson-meta">共 ' + (c.lessonCount || 0) + ' 节课时';
      if (c.myProgress) html += ' · 已学完 ' + c.myProgress.completedLessons + ' 节';
      html += '</span>';
      html += '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-crs-act="open-course" data-course-id="' + esc(c.id) + '"'
        + (c.myProgress && c.myProgress.lastLessonId ? ' data-lesson-id="' + esc(c.myProgress.lastLessonId) + '"' : '') + '>'
        + (c.myProgress && c.myProgress.lastLessonId ? '继续学习' : '进入课程') + '</button>';
      html += '</div></article>';
    });
    html += '</div>';
    return html;
  }

  function syllabusHtml(state) {
    var detail = state.courseDetail;
    if (!detail) return '';
    var chapters = detail.chapters || [];
    var html = '<aside class="crs-syllabus' + (state.syllabusMobileOpen ? '' : ' is-collapsed-mobile') + '" id="crs-syllabus">';
    html += '<div class="crs-syllabus-back"><button type="button" class="crs-pill-btn" data-crs-act="catalog">← 返回课程大厅</button></div>';
    html += '<h3 class="crs-course-card-title">' + esc(detail.course.title) + '</h3>';
    if (!chapters.length) {
      html += '<div class="crs-empty">暂无已发布章节</div>';
    } else {
      chapters.forEach(function (ch, chIdx) {
        var chNo = chIdx + 1;
        html += '<div class="crs-syllabus-chapter">';
        html += '<div class="crs-chapter-title"><span class="crs-node-tag crs-node-tag--chapter">第 ' + chNo + ' 章</span><span>' + esc(ch.title) + '</span></div>';
        html += '<div class="crs-syllabus-lessons">';
        (ch.lessons || []).forEach(function (l, lsIdx) {
          var isActive = String(state.activeLessonId) === String(l.id);
          var lsCode = chNo + '.' + (lsIdx + 1);
          html += '<button type="button" class="crs-lesson-item' + (isActive ? ' active' : '') + '" data-crs-act="open-lesson" data-lesson-id="' + esc(l.id) + '">';
          html += '<span class="crs-syllabus-lesson-head"><span class="crs-node-tag crs-node-tag--lesson">课时 ' + lsCode + '</span><span>' + (l.progressState === 'completed' ? '✓ ' : '') + esc(l.title) + '</span></span>';
          html += '<span class="crs-lesson-meta">';
          if (l.isFreePreview) html += '<span>免费试看</span>';
          if (l.videoDurationLabel) html += '<span>' + esc(l.videoDurationLabel) + '</span>';
          if (l.assignmentMode === 'required') html += '<span>必做作业</span>';
          else if (l.assignmentMode === 'optional') html += '<span>选做作业</span>';
          if (l.myHomeworkStatus) html += hwStatusBadge(l.myHomeworkStatus, l.myHomeworkGradeLevel);
          html += '</span></button>';
        });
        html += '</div></div>';
      });
    }
    html += '</aside>';
    return html;
  }

  function audioPptPlayerHtml(lesson, state) {
    var ap = lesson.audioPpt;
    var slides = ap.slides || [];
    var curSlide = slides.find(function (s) { return Number(s.index) === Number(apRuntime.currentSlideIdx); }) || slides[0];
    var exercises = (state && Array.isArray(state.exercises)) ? state.exercises : [];
    var isDesync = !apRuntime.autoSync && apRuntime.currentSlideIdx !== apRuntime.audioSlideIdx;

    var html = '<div class="crs-ap-wrap" id="crs-ap-wrap">';
    html += '<div class="crs-ap-stage-head">';
    html += '<span class="crs-ap-slide-label" id="crs-ap-slide-label">'
      + (curSlide ? ('第 ' + esc(curSlide.index) + ' / ' + esc(slides.length) + ' 页 · ' + esc(curSlide.title)) : 'PPT 加载中')
      + '</span>';
    html += '<div class="crs-ap-head-actions">';
    html += '<button type="button" class="crs-pill-btn crs-btn-sm" data-crs-act="ap-prev-slide">← 上一页</button>';
    html += '<button type="button" class="crs-pill-btn crs-btn-sm" data-crs-act="ap-next-slide">下一页 →</button>';
    html += '<button type="button" class="crs-pill-btn crs-btn-sm' + (apRuntime.autoSync ? ' crs-pill-btn--primary' : '') + '" id="crs-ap-sync-btn" data-crs-act="ap-toggle-sync">🔗 跟随音频</button>';
    html += '<label class="crs-checkbox-label crs-ap-chk"><input type="checkbox" id="crs-ap-autopause"' + (apRuntime.autoPauseEx ? ' checked' : '') + '> 到点自动弹作业</label>';
    html += '</div></div>';

    html += '<div class="crs-ap-desync' + (isDesync ? ' is-open' : '') + '" id="crs-ap-desync">';
    html += '<span>当前自由浏览第 <strong id="crs-ap-manual-num">' + esc(apRuntime.currentSlideIdx) + '</strong> 页，音频正讲第 <strong id="crs-ap-audio-num">' + esc(apRuntime.audioSlideIdx) + '</strong> 页</span>';
    html += '<div class="crs-actions-row">';
    html += '<button type="button" class="crs-pill-btn crs-btn-sm" data-crs-act="ap-jump-audio-to-slide">音频跳到此页</button>';
    html += '<button type="button" class="crs-pill-btn crs-btn-sm crs-pill-btn--primary" data-crs-act="ap-resume-sync">回到当前讲解页</button>';
    html += '</div></div>';

    html += '<div class="crs-ap-viewport" data-crs-act="ap-zoom-slide" title="点击放大查看 2K 无损 PPT">';
    if (curSlide) {
      html += '<img class="crs-ap-slide-img" id="crs-ap-slide-img" src="' + esc(curSlide.imageUrl) + '" alt="' + esc(curSlide.title) + '">';
    }
    html += '</div>';

    var isPlayingNow = !!(apRuntime.audioEl && !apRuntime.audioEl.paused);
    html += '<div class="crs-ap-controls">';
    html += '<button type="button" class="crs-ap-play-btn" id="crs-ap-play-btn" data-crs-act="ap-toggle-play" data-state="'
      + (isPlayingNow ? 'playing' : 'paused') + '" aria-label="' + (isPlayingNow ? '暂停播放' : '开始播放') + '">'
      + apPlayIconSvg(isPlayingNow) + '</button>';
    html += '<button type="button" class="crs-pill-btn crs-btn-sm" data-crs-act="ap-skip" data-delta="-15">-15s</button>';
    html += '<button type="button" class="crs-pill-btn crs-btn-sm" data-crs-act="ap-skip" data-delta="15">+15s</button>';
    html += '<span class="crs-ap-time" id="crs-ap-time">' + fmtSec(apRuntime.audioEl ? apRuntime.audioEl.currentTime : 0) + ' / ' + fmtSec(ap.durationSec) + '</span>';
    html += '<input type="range" class="crs-ap-range" id="crs-ap-range" min="0" max="' + esc(Math.max(1, Math.round(ap.durationSec))) + '" value="' + esc(Math.floor(apRuntime.audioEl ? apRuntime.audioEl.currentTime : 0)) + '" aria-label="播放进度">';
    html += '<select class="crs-select crs-ap-speed" id="crs-ap-speed" aria-label="倍速播放">'
      + '<option value="0.85">0.85x</option><option value="1" selected>1.0x</option><option value="1.25">1.25x</option>'
      + '<option value="1.5">1.5x</option><option value="1.75">1.75x</option><option value="2">2.0x</option></select>';
    html += '</div>';

    html += '<div class="crs-ap-meta-bar">';
    html += '<span id="crs-ap-stream-stat">⚡ 10s 分片流式播放 · 按需缓冲省流量</span>';
    if (exercises.length) {
      html += '<div class="crs-ap-ex-pills">';
      exercises.forEach(function (ex, idx) {
        html += '<button type="button" class="crs-pill-btn crs-btn-sm' + (ex.submitted ? ' crs-pill-btn--ok' : '') + '" data-crs-act="open-inline-ex" data-ex-id="' + esc(ex.id) + '">'
          + (ex.submitted ? '✓ ' : '⚡ ') + '练习' + (idx + 1) + ' (' + fmtSec(ex.triggerSec) + ')</button>';
      });
      html += '</div>';
    }
    html += '</div>';

    if (slides.length) {
      html += '<div class="crs-ap-thumbs" id="crs-ap-thumbs">';
      slides.forEach(function (s) {
        var active = Number(s.index) === Number(apRuntime.currentSlideIdx);
        html += '<button type="button" class="crs-ap-thumb' + (active ? ' active' : '') + '" data-crs-act="ap-select-slide" data-slide-idx="' + esc(s.index) + '" title="第 ' + esc(s.index) + ' 页 (' + fmtSec(s.startSec) + ') ' + esc(s.title) + '">';
        html += '<img src="' + esc(s.thumbUrl || s.imageUrl) + '" loading="lazy" alt="第' + esc(s.index) + '页">';
        html += '<span class="crs-ap-thumb-cap">' + esc(s.index) + '. ' + fmtSec(s.startSec) + ' ' + esc(s.title) + '</span>';
        html += '</button>';
      });
      html += '</div>';
    }
    html += '</div>';
    return html;
  }

  function playerHtml(lesson, state) {
    if (!lesson) return '';
    if (lesson.deliveryMode === 'audio_ppt' && lesson.audioPpt) {
      return audioPptPlayerHtml(lesson, state);
    }
    if (!lesson.video || !lesson.video.embedUrl) return '';
    var v = lesson.video;
    var html = '<div class="course-player-wrap">';
    html += '<div class="course-player-aspect">';
    html += '<iframe class="course-player-iframe" src="' + esc(v.embedUrl) + '"'
      + ' allowfullscreen="true" allow="fullscreen" loading="lazy" referrerpolicy="strict-origin-when-cross-origin" title="' + esc(lesson.title) + '"></iframe>';
    html += '</div>';
    html += '<div class="course-player-bar">';
    html += '<span>B站录播 · 第 ' + esc(v.page || 1) + ' P' + (v.durationLabel ? (' · 参考时长 ' + esc(v.durationLabel)) : '') + '</span>';
    if (v.watchUrl) {
      html += '<a class="course-player-link" href="' + esc(v.watchUrl) + '" target="_blank" rel="noopener noreferrer">画质受限或手机端卡顿？去 B 站打开本节高清原片 ↗</a>';
    }
    html += '</div></div>';
    return html;
  }

  function attemptsHistoryHtml(hw, highlightAttemptNo, allowOptOut) {
    if (!hw || !hw.attempts || !hw.attempts.length) return '';
    var html = '<div class="crs-attempts-list">';
    if (allowOptOut) {
      html += '<div class="crs-notice-banner">';
      if (hw.teacherHiddenFromPeers) {
        html += '该作业已由老师设为仅师生可见（不参与完结互看）。';
      } else {
        html += '<label class="crs-checkbox-label">'
          + '<input type="checkbox" data-crs-act="toggle-opt-out" data-course-id="' + esc(hw.courseId) + '" data-lesson-id="' + esc(hw.lessonId) + '"'
          + (hw.studentOptOutPeerShare ? ' checked' : '') + '>'
          + ' 不参与本节完结后的同课同学互看（随时可自助撤回或恢复公开）</label>';
      }
      html += '</div>';
    }

    hw.attempts.forEach(function (att) {
      var isHi = highlightAttemptNo && Number(att.attemptNo) === Number(highlightAttemptNo);
      html += '<div class="crs-attempt-card' + (isHi ? ' crs-attempt-card--highlight' : '') + '" data-crs-attempt="' + esc(att.attemptNo) + '">';
      html += '<div class="crs-actions-row">';
      html += '<strong>第 ' + esc(att.attemptNo) + ' 轮提交</strong>';
      if (att.attemptState === 'withdrawn') html += '<span class="crs-badge crs-badge--archived">已撤回</span>';
      else if (att.attemptState === 'submitted') html += '<span class="crs-badge crs-badge--submitted">待老师批改</span>';
      else if (att.latestReviewResult) html += reviewResultBadge(att.latestReviewResult);
      html += '<span class="crs-lesson-meta">提交于 ' + esc(fmtTime(att.submittedAt)) + '</span>';
      html += '</div>';
      html += '<div class="crs-markdown-body" data-crs-md-target="attempt-' + esc(att.attemptNo) + '"></div>';

      (att.reviews || []).forEach(function (rev) {
        html += '<div class="crs-review-box" data-crs-review-attempt="' + esc(att.attemptNo) + '">';
        html += '<div class="crs-actions-row">';
        html += '<strong>' + (rev.revisionKind === 'errata' ? ('老师评语补充/勘误（第 ' + esc(rev.versionNo) + ' 版）') : '老师批改评语') + '</strong>';
        html += reviewResultBadge(rev.reviewResult);
        html += '<span class="crs-lesson-meta">' + esc(rev.reviewerName) + ' · ' + esc(fmtTime(rev.createdAt)) + '</span>';
        html += '</div>';
        html += '<div class="crs-markdown-body" data-crs-md-target="review-' + esc(att.attemptNo) + '-' + esc(rev.versionNo) + '"></div>';
        html += '</div>';
      });
      html += '</div>';
    });
    html += '</div>';
    return html;
  }

  function exercisesTabHtml(state) {
    var data = state.lessonDetail;
    var lesson = data && data.lesson;
    var list = state.exercises || [];
    if (state.exercisesLoading && !list.length) {
      return '<div class="crs-empty">正在加载课中作业…</div>';
    }
    if (!list.length) {
      return '<div class="crs-empty">本课时未设置课中作业。</div>';
    }
    var doneEx = list.filter(function (e) { return e.submitted; }).length;
    var hasAfterHw = !!(lesson && lesson.assignmentMode !== 'none');
    var html = '<div class="crs-card crs-ex-summary-box">';
    html += '<div class="crs-actions-row"><strong>⚡ 课中作业（已完成 ' + doneEx + ' / ' + list.length + ' 题）</strong>'
      + '<span class="crs-lesson-meta">'
      + (hasAfterHw ? '听课弹点作答会自动保存，也可一键同步汇总至「课后作业」交由老师批改' : '听课弹点作答结果已保存在你的个人学习记录中，随时可回顾修改')
      + '</span></div>';
    html += '<div class="crs-ex-list">';
    list.forEach(function (ex, idx) {
      html += '<div class="crs-ex-row' + (ex.submitted ? ' is-done' : '') + '">';
      html += '<div><strong>' + (idx + 1) + '. ' + esc(ex.title) + '</strong> '
        + '<span class="crs-badge' + (ex.submitted ? ' crs-badge--pass' : '') + '">' + (ex.submitted ? '✓ 已作答' : fmtSec(ex.triggerSec) + ' 弹点') + '</span>';
      if (Array.isArray(ex.liveData) && ex.liveData.length) {
        ex.liveData.forEach(function (ld) {
          html += '<div class="crs-lesson-meta">🏦 ' + esc(ld.label) + '：<strong>' + esc(ld.value) + '</strong>'
            + (ld.subtext ? ('（' + esc(ld.subtext) + '）') : '') + '</div>';
        });
      }
      var hasSecLinks = Array.isArray(ex.securityLinks) && ex.securityLinks.length;
      var hasSiteLinks = Array.isArray(ex.siteLinks) && ex.siteLinks.length;
      if (hasSecLinks || hasSiteLinks) {
        html += '<div class="crs-ex-sec-links">';
        if (hasSecLinks) {
          ex.securityLinks.forEach(function (lk) {
            html += '<a class="crs-pill-btn crs-btn-sm" href="/?main=stock-analysis&code=' + encodeURIComponent(lk.code) + '" target="_blank" rel="noopener noreferrer">📈 ' + esc(lk.label) + '（' + esc(lk.code) + '）↗</a>';
          });
        }
        if (hasSiteLinks) {
          ex.siteLinks.forEach(function (sl) {
            html += '<a class="crs-pill-btn crs-btn-sm" href="/?main=' + encodeURIComponent(sl.page) + '" target="_blank" rel="noopener noreferrer">📊 ' + esc(sl.label) + ' ↗</a>';
          });
        }
        html += '</div>';
      }
      html += '</div>';
      html += '<div class="crs-actions-row">'
        + '<button type="button" class="crs-pill-btn crs-btn-sm crs-pill-btn--primary" data-crs-act="open-inline-ex" data-ex-id="' + esc(ex.id) + '">' + (ex.submitted ? '修改 / 看解析' : '立即作答') + '</button>'
        + '<button type="button" class="crs-pill-btn crs-btn-sm" data-crs-act="ap-seek" data-sec="' + esc(Math.max(0, Number(ex.triggerSec || 0) - 5)) + '">跳到讲解处</button>'
        + '</div></div>';
    });
    html += '</div>';
    if (hasAfterHw) {
      html += '<div class="crs-actions-row crs-mt-sm">'
        + '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-crs-act="sync-ex-to-hw"' + (state.saving ? ' disabled' : '') + '>一键同步课中作答至「课后作业」→</button>'
        + '<button type="button" class="crs-pill-btn" data-crs-act="tab" data-tab="homework">前往「课后作业」</button>'
        + '</div>';
    }
    html += '</div>';
    return html;
  }

  function homeworkTabHtml(state) {
    var data = state.lessonDetail;
    var lesson = data.lesson;
    var perms = data.permissions;
    var hw = data.myHomework;

    if (lesson.assignmentMode === 'none') {
      return '<div class="crs-empty">本课时未设置课后作业。</div>';
    }

    var html = '';
    if (state.exercises && state.exercises.length) {
      var doneEx = state.exercises.filter(function (e) { return e.submitted; }).length;
      html += '<div class="crs-notice-banner">本节另含 ' + state.exercises.length + ' 道课中作业（已完成 ' + doneEx + ' / ' + state.exercises.length + ' 题），作答后可一键同步汇总到下方课后作业草稿。'
        + ' <button type="button" class="crs-pill-btn crs-btn-sm" data-crs-act="tab" data-tab="exercises">查看「课中作业」</button></div>';
    }
    html += '<div class="crs-card">';
    html += '<h4>课后作业题目（' + (lesson.assignmentMode === 'required' ? '必做，通过后自动完课' : '选做') + '）</h4>';
    html += '<div class="crs-markdown-body" id="crs-lesson-prompt-md"></div>';
    html += '</div>';

    if (hw && hw.status === 'submitted') {
      html += '<div class="crs-notice-banner crs-notice-banner--ok">你的第 ' + esc(hw.activeAttemptNo) + ' 轮作业已提交，正在等待老师批改。'
        + '<button type="button" class="crs-pill-btn crs-pill-btn--danger" data-crs-act="withdraw-hw"' + (state.saving ? ' disabled' : '') + '>撤回修改</button></div>';
    } else if (hw && hw.status === 'passed') {
      html += '<div class="crs-notice-banner crs-notice-banner--ok">恭喜！本节作业已获老师批改通过（'
        + (hw.gradeLevel === 'excellent' ? '🌟 优秀通过' : '✓ 合格通过') + '）。</div>';
    } else if (!perms.canSubmitHomework) {
      var reason = !isLoggedIn()
        ? '请先登录后提交课后作业。'
        : (perms.hasViewedPeers
            ? '你已浏览过本节公开作业，无法直接补交；如需重做请联系课程老师单独开启补交许可。'
            : (lesson.submissionState === 'closed' ? '本节作业已截止收件。' : '免费试看暂不开放提交作业，请开通正式课程权限。'));
      html += '<div class="crs-notice-banner crs-notice-banner--warn">' + esc(reason) + '</div>';
    } else {
      html += '<div class="crs-notice-banner">隐私提示：本节作业收件完结并由老师开放同课互看后，已通过作业将按脱敏昵称向同课同学展示。请勿在正文或截图中暴露实盘资金账号或个人敏感隐私；也可勾选下方选项随时关闭公开。</div>';
      html += '<div class="crs-editor-host" id="crs-student-editor-host"></div>';
      html += '<div class="crs-actions-row">';
      html += '<label class="crs-checkbox-label"><input type="checkbox" id="crs-draft-opt-out"' + (state.draftOptOut ? ' checked' : '') + '> 不参与完结后的同课同学互看</label>';
      html += '<button type="button" class="crs-pill-btn" data-crs-act="preview-peer-view">👁 预览同学互看效果</button>';
      html += '<button type="button" class="crs-pill-btn" data-crs-act="save-draft"' + (state.saving ? ' disabled' : '') + '>保存草稿</button>';
      html += '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-crs-act="submit-hw"' + (state.saving ? ' disabled' : '') + '>'
        + (hw && hw.status === 'needs_revision' ? '提交订正重交' : '正式提交作业') + '</button>';
      html += '</div>';
    }

    html += attemptsHistoryHtml(hw, state.highlightAttemptNo, !!(hw && hw.lastAllocatedAttemptNo >= 1));
    return html;
  }

  function peersTabHtml(state) {
    var data = state.lessonDetail;
    var perms = data.permissions;
    if (!perms.canReadPeerHomeworks) {
      var msg = data.lesson.peerShareState !== 'shared'
        ? '本节作业正在进行中或尚未开放同课互看，目前严格保持仅师生私密可见。'
        : '需登录后且具备本课正式学习资格方可浏览同课同学互看作业。';
      return '<div class="crs-notice-banner">' + esc(msg) + '</div>';
    }
    if (state.peerLoading) return '<div class="crs-empty">正在加载同课作业…</div>';
    if (state.peerError) return '<div class="crs-empty">' + esc(state.peerError) + '</div>';

    if (state.peerDetail) {
      var d = state.peerDetail;
      var html = '<div class="crs-actions-row"><button type="button" class="crs-pill-btn" data-crs-act="peer-back">← 返回互看列表</button></div>';
      html += '<div class="crs-card">';
      html += '<div class="crs-actions-row"><strong>' + esc(d.authorDisplayName) + '</strong>'
        + reviewResultBadge(d.gradeLevel)
        + '<span class="crs-lesson-meta">批改于 ' + esc(fmtTime(d.lastGradedAt)) + '</span></div>';
      html += '<div class="crs-markdown-body" id="crs-peer-detail-content"></div>';
      if (d.latestReview) {
        html += '<div class="crs-review-box"><div class="crs-actions-row"><strong>'
          + (d.latestReview.isErrata ? '老师评语（已修订最新第 ' + esc(d.latestReview.versionNo) + ' 版）' : '老师评语') + '</strong>'
          + '<span class="crs-lesson-meta">' + esc(d.latestReview.reviewerName) + '</span></div>'
          + '<div class="crs-markdown-body" id="crs-peer-detail-review"></div></div>';
      }
      html += '</div>';
      return html;
    }

    if (!state.peerList.length) return '<div class="crs-empty">本节暂无公开展示的同学作业。</div>';
    var listHtml = '';
    state.peerList.forEach(function (it) {
      listHtml += '<article class="crs-peer-card">';
      listHtml += '<div class="crs-actions-row"><strong>' + esc(it.authorDisplayName) + '</strong>'
        + reviewResultBadge(it.gradeLevel)
        + '<span class="crs-lesson-meta">' + (it.imageCount > 0 ? ('含 ' + it.imageCount + ' 张图 · ') : '') + esc(fmtTime(it.lastGradedAt)) + '</span></div>';
      listHtml += '<p class="crs-course-card-summary">' + esc(it.contentSummary || '（点击查看全文）') + '</p>';
      listHtml += '<div class="crs-actions-row"><button type="button" class="crs-pill-btn" data-crs-act="open-peer" data-homework-id="' + esc(it.homeworkId) + '">查看完整作业与评语 →</button></div>';
      listHtml += '</article>';
    });
    return listHtml;
  }

  function caseLinksHtml(caseLinks) {
    if (!Array.isArray(caseLinks) || !caseLinks.length) return '';
    var html = '<section class="crs-card crs-case-links" aria-label="本节关联案例与实操">';
    html += '<h4>本节关联案例与实操</h4><div class="crs-actions-row">';
    caseLinks.forEach(function (item) {
      if (!item) return;
      if (item.linkType === 'classroom' && item.classroomId) {
        var cLabel = item.label || item.classroomTitle || '课堂实操沙盘';
        html += '<a class="crs-pill-btn" href="/classroom.html" target="_blank" rel="noopener noreferrer">🎯 ' + esc(cLabel) + ' ↗</a>';
      } else if (item.linkType === 'security' && item.tsCode) {
        var sLabel = item.label || item.securityName || item.tsCode;
        var url = '/?main=stock-analysis&code=' + encodeURIComponent(item.tsCode);
        html += '<a class="crs-pill-btn" href="' + esc(url) + '">📈 ' + esc(sLabel) + '（' + esc(item.tsCode) + '）</a>';
      }
    });
    html += '</div></section>';
    return html;
  }

  function transcriptTabHtml(state) {
    var ap = state.lessonDetail && state.lessonDetail.lesson && state.lessonDetail.lesson.audioPpt;
    var list = (ap && Array.isArray(ap.transcript)) ? ap.transcript : [];
    if (!list.length) return '<div class="crs-empty">本课时暂无同步逐字稿。</div>';
    var kw = String(apRuntime.transcriptKeyword || '').trim().toLowerCase();
    var filtered = kw ? list.filter(function (p) { return String(p.text || '').toLowerCase().indexOf(kw) >= 0; }) : list;
    var html = '<div class="crs-tx-search-row">';
    html += '<input type="search" class="crs-input crs-input--grow" id="crs-tx-search" value="' + esc(apRuntime.transcriptKeyword) + '" placeholder="搜关键词瞬间定位（点任意段落同步跳播音频与 PPT）…">';
    html += '<span class="crs-lesson-meta">匹配 ' + filtered.length + ' / ' + list.length + ' 段</span>';
    html += '</div>';
    if (!filtered.length) {
      html += '<div class="crs-empty">未匹配到相关逐字稿内容。</div>';
      return html;
    }
    html += '<div class="crs-tx-list" id="crs-tx-list">';
    filtered.forEach(function (p) {
      html += '<button type="button" class="crs-tx-item" data-crs-act="ap-seek" data-sec="' + esc(p.startSec) + '" data-tx-start="' + esc(p.startSec) + '" data-tx-end="' + esc(p.endSec) + '">';
      html += '<span class="crs-tx-head"><span class="crs-tx-time">▶ ' + fmtSec(p.startSec) + '</span><span class="crs-badge">PPT 第 ' + esc(p.slideIndex || 1) + ' 页</span></span>';
      html += '<span class="crs-tx-body">' + esc(p.text) + '</span>';
      html += '</button>';
    });
    html += '</div>';
    return html;
  }

  function qaTabHtml(state) {
    var counts = state.questionCounts || { total: 0, pending: 0, answered: 0 };
    var curSec = apRuntime.audioEl ? Math.floor(apRuntime.audioEl.currentTime || 0) : null;
    var hasAudio = !!(state.lessonDetail && state.lessonDetail.lesson && state.lessonDetail.lesson.audioPpt);
    var html = '<div class="crs-qa-wrap">';
    if (isLoggedIn()) {
      html += '<div class="crs-qa-composer">';
      html += '<textarea class="crs-textarea" id="crs-qa-input" rows="3" placeholder="听完课还有什么疑问？写下你的问题，讲师回复后会通过站内铃铛通知你…"></textarea>';
      html += '<div class="crs-actions-row crs-qa-composer-foot">';
      if (hasAudio) {
        html += '<label class="crs-checkbox-label"><input type="checkbox" id="crs-qa-attach-time" checked> 关联当前位置：'
          + '<strong id="crs-qa-attach-label">' + fmtSec(curSec || 0) + ' · PPT 第 ' + esc(apRuntime.currentSlideIdx) + ' 页</strong></label>';
      }
      html += '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-crs-act="qa-submit"' + (state.saving ? ' disabled' : '') + '>提交提问</button>';
      html += '</div></div>';
    }
    html += '<div class="crs-actions-row crs-qa-filters">';
    html += '<button type="button" class="crs-pill-btn crs-btn-sm' + (state.questionFilter === 'all' ? ' crs-pill-btn--primary' : '') + '" data-crs-act="qa-filter" data-filter="all">全部 (' + esc(counts.total) + ')</button>';
    html += '<button type="button" class="crs-pill-btn crs-btn-sm' + (state.questionFilter === 'pending' ? ' crs-pill-btn--primary' : '') + '" data-crs-act="qa-filter" data-filter="pending">待讲师回答 (' + esc(counts.pending) + ')</button>';
    html += '<button type="button" class="crs-pill-btn crs-btn-sm' + (state.questionFilter === 'answered' ? ' crs-pill-btn--primary' : '') + '" data-crs-act="qa-filter" data-filter="answered">讲师已回复 (' + esc(counts.answered) + ')</button>';
    html += '</div>';

    if (state.questionsLoading) {
      html += '<div class="crs-empty">正在加载课后问答…</div></div>';
      return html;
    }
    if (!state.questions || !state.questions.length) {
      html += '<div class="crs-empty">当前暂无提问，欢迎提出本课第一个问题。</div></div>';
      return html;
    }

    state.questions.forEach(function (q) {
      var isHi = state.highlightQuestionId && String(q.id) === String(state.highlightQuestionId);
      html += '<article class="crs-qa-item' + (q.isPinned ? ' is-pinned' : '') + (isHi ? ' crs-attempt-card--highlight' : '') + '" data-qa-id="' + esc(q.id) + '">';
      html += '<div class="crs-qa-meta">';
      html += '<div class="crs-actions-row"><strong>' + esc(q.authorDisplayName) + '</strong>'
        + '<span class="crs-lesson-meta">' + esc(fmtTime(q.createdAt)) + '</span>'
        + (q.isPinned ? '<span class="crs-badge crs-badge--login">📌 精选问答</span>' : '')
        + '<span class="crs-badge ' + (q.hasTeacherReply ? 'crs-badge--pass' : 'crs-badge--submitted') + '">' + (q.hasTeacherReply ? '✓ 讲师已回复' : '待回答') + '</span></div>';
      if (q.anchorSec !== null && q.anchorSec !== undefined && hasAudio) {
        html += '<button type="button" class="crs-pill-btn crs-btn-sm" data-crs-act="ap-seek" data-sec="' + esc(q.anchorSec) + '">▶ ' + fmtSec(q.anchorSec) + (q.anchorSlideIndex ? (' · P' + esc(q.anchorSlideIndex)) : '') + '</button>';
      }
      html += '</div>';
      html += '<p class="crs-qa-body">' + esc(q.bodyText) + '</p>';

      if (q.replies && q.replies.length) {
        html += '<div class="crs-qa-replies">';
        q.replies.forEach(function (r) {
          html += '<div class="crs-qa-reply' + (r.isTeacher ? ' is-teacher' : '') + '">';
          html += '<div class="crs-qa-reply-head">' + (r.isTeacher ? '<span class="crs-badge crs-badge--login">讲师回复</span> ' : '')
            + '<strong>' + esc(r.authorDisplayName) + '</strong> <span class="crs-lesson-meta">' + esc(fmtTime(r.createdAt)) + '</span></div>';
          html += '<div class="crs-qa-reply-text">' + esc(r.bodyText) + '</div>';
          html += '</div>';
        });
        html += '</div>';
      }

      if (state.canAnswerQuestions || q.isMine) {
        html += '<div class="crs-qa-reply-form">';
        html += '<textarea class="crs-textarea" rows="2" data-qa-reply-input="' + esc(q.id) + '" placeholder="' + (state.canAnswerQuestions ? '以讲师/助教身份回复该学员问题…' : '补充追问…') + '"></textarea>';
        html += '<div class="crs-actions-row">';
        html += '<button type="button" class="crs-pill-btn crs-btn-sm crs-pill-btn--primary" data-crs-act="qa-reply" data-question-id="' + esc(q.id) + '"' + (state.saving ? ' disabled' : '') + '>' + (state.canAnswerQuestions ? '发布讲师回复' : '发送追问') + '</button>';
        if (state.canModerateQuestions) {
          html += '<button type="button" class="crs-pill-btn crs-btn-sm" data-crs-act="qa-pin" data-question-id="' + esc(q.id) + '" data-pinned="' + (q.isPinned ? '0' : '1') + '">' + (q.isPinned ? '取消精选' : '📌 设为精选') + '</button>';
          html += '<button type="button" class="crs-pill-btn crs-btn-sm crs-pill-btn--danger" data-crs-act="qa-hide" data-question-id="' + esc(q.id) + '">隐藏</button>';
        }
        html += '</div></div>';
      }
      html += '</article>';
    });
    html += '</div>';
    return html;
  }

  function calibrateTabHtml(state) {
    var data = state.lessonDetail;
    if (!data || !data.permissions || !data.permissions.canManageCourse || !data.lesson || !data.lesson.audioPpt) {
      return '<div class="crs-empty">仅课程负责人或管理员可校准时间轴。</div>';
    }
    var slides = data.lesson.audioPpt.slides || [];
    var exs = state.exercises || [];
    var html = '<div class="crs-cal-wrap">';
    html += '<div class="crs-actions-row crs-cal-bar">'
      + '<span class="crs-lesson-meta">播放到翻页或弹题处点击「用当前秒」微调，改完点右上角保存生效。</span>'
      + '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-crs-act="cal-save"' + (state.saving ? ' disabled' : '') + '>保存时间轴校准</button></div>';
    html += '<h4 class="crs-cal-heading">PPT 翻页时间点（秒）</h4>';
    slides.forEach(function (s) {
      html += '<div class="crs-cal-row">';
      html += '<strong>P' + esc(s.index) + '</strong>';
      html += '<input type="number" class="crs-input crs-cal-sec" step="1" min="0" data-cal-slide="' + esc(s.index) + '" value="' + esc(s.startSec) + '">';
      html += '<span class="crs-cal-title">' + esc(s.title) + '</span>';
      html += '<button type="button" class="crs-pill-btn crs-btn-sm" data-crs-act="cal-stamp-slide" data-slide-idx="' + esc(s.index) + '">用当前秒</button>';
      html += '</div>';
    });
    if (exs.length) {
      html += '<h4 class="crs-cal-heading">随堂作业弹点（秒）</h4>';
      exs.forEach(function (ex) {
        html += '<div class="crs-cal-row">';
        html += '<strong>作业</strong>';
        html += '<input type="number" class="crs-input crs-cal-sec" step="1" min="0" data-cal-ex="' + esc(ex.id) + '" value="' + esc(ex.triggerSec) + '">';
        html += '<span class="crs-cal-title">' + esc(ex.title) + '</span>';
        html += '<button type="button" class="crs-pill-btn crs-btn-sm" data-crs-act="cal-stamp-ex" data-ex-id="' + esc(ex.id) + '">用当前秒</button>';
        html += '</div>';
      });
    }
    html += '</div>';
    return html;
  }

  function studyHtml(state) {
    if (state.loading && !state.courseDetail) return '<div class="crs-card"><div class="crs-empty">正在加载课程…</div></div>';
    if (state.error) return '<div class="crs-card"><div class="crs-empty">' + esc(state.error) + '</div></div>';

    var html = '<button type="button" class="crs-mobile-syllabus-toggle" data-crs-act="toggle-syllabus">'
      + (state.syllabusMobileOpen ? '收起课程目录 ▲' : '展开课程目录 ▼') + '</button>';
    html += '<div class="crs-study-layout">';
    html += syllabusHtml(state);
    html += '<div class="crs-card">';

    if (state.loading) {
      html += '<div class="crs-empty">正在加载课时内容…</div>';
    } else if (state.lessonError) {
      html += '<div class="crs-notice-banner crs-notice-banner--warn">' + esc(state.lessonError.message) + '</div>';
      if (state.lessonError.payload && state.lessonError.payload.hasOwnHistoryHomework) {
        html += '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-crs-act="open-my-hw" data-homework-id="'
          + esc(state.lessonError.payload.ownHomeworkId) + '">前往「我的作业」查看本人历史提交与老师评语</button>';
      }
    } else if (!state.lessonDetail) {
      html += '<div class="crs-empty">请从左侧选择一个课时开始学习。</div>';
    } else {
      var data = state.lessonDetail;
      var lesson = data.lesson;
      var hasAudioPpt = lesson.deliveryMode === 'audio_ppt' && !!lesson.audioPpt;
      var exTotal = (state.exercises && state.exercises.length) || (hasAudioPpt && Number(lesson.audioPpt.exerciseCount || 0)) || 0;
      var exDone = (state.exercises || []).filter(function (e) { return e && e.submitted; }).length;
      var hasExercises = hasAudioPpt && exTotal > 0;
      var hasHomework = lesson.assignmentMode !== 'none';
      var qaCount = (state.questionCounts && state.questionCounts.total) || 0;

      html += '<div class="crs-study-lesson-head">';
      html += '<h3 class="crs-course-card-title">' + esc(lesson.title) + '</h3>';
      if (isLoggedIn()) {
        if (data.progress.state === 'completed') {
          html += '<span class="crs-badge crs-badge--pass">✓ 已学完</span>';
          if (data.permissions.canManualComplete) {
            html += '<button type="button" class="crs-pill-btn" data-crs-act="mark-incomplete">取消完课</button>';
          }
        } else if (data.permissions.canManualComplete) {
          html += '<button type="button" class="crs-pill-btn" data-crs-act="mark-complete">✓ 标记本节已学完</button>';
        }
      }
      html += '</div>';

      html += playerHtml(lesson, state);

      html += '<div class="crs-tabs" role="tablist">';
      html += '<button type="button" class="crs-tab-btn' + (state.activeTab === 'lecture' ? ' active' : '') + '" data-crs-act="tab" data-tab="lecture">配套讲义</button>';
      if (hasAudioPpt && lesson.audioPpt.transcript && lesson.audioPpt.transcript.length) {
        html += '<button type="button" class="crs-tab-btn' + (state.activeTab === 'transcript' ? ' active' : '') + '" data-crs-act="tab" data-tab="transcript">同步逐字稿</button>';
      }
      if (hasExercises) {
        html += '<button type="button" class="crs-tab-btn' + (state.activeTab === 'exercises' ? ' active' : '') + '" data-crs-act="tab" data-tab="exercises">课中作业 (' + exDone + '/' + exTotal + ')</button>';
      }
      if (hasHomework) {
        html += '<button type="button" class="crs-tab-btn' + (state.activeTab === 'homework' ? ' active' : '') + '" data-crs-act="tab" data-tab="homework">课后作业</button>';
      }
      if (lesson.assignmentMode !== 'none') {
        html += '<button type="button" class="crs-tab-btn' + (state.activeTab === 'peers' ? ' active' : '') + '" data-crs-act="tab" data-tab="peers">完结同学互看</button>';
      }
      html += '<button type="button" class="crs-tab-btn' + (state.activeTab === 'qa' ? ' active' : '') + '" data-crs-act="tab" data-tab="qa">课后问答' + (qaCount > 0 ? (' (' + qaCount + ')') : '') + '</button>';
      if (hasAudioPpt && data.permissions && data.permissions.canManageCourse) {
        html += '<button type="button" class="crs-tab-btn' + (state.activeTab === 'calibrate' ? ' active' : '') + '" data-crs-act="tab" data-tab="calibrate">校准时间轴</button>';
      }
      html += '</div>';

      if (state.activeTab === 'lecture') {
        html += '<div class="crs-markdown-body" id="crs-lesson-lecture-md"></div>';
        html += caseLinksHtml(data.caseLinks);
      } else if (state.activeTab === 'transcript') {
        html += transcriptTabHtml(state);
      } else if (state.activeTab === 'exercises') {
        html += exercisesTabHtml(state);
      } else if (state.activeTab === 'homework') {
        html += homeworkTabHtml(state);
      } else if (state.activeTab === 'peers') {
        html += peersTabHtml(state);
      } else if (state.activeTab === 'qa') {
        html += qaTabHtml(state);
      } else if (state.activeTab === 'calibrate') {
        html += calibrateTabHtml(state);
      }
    }

    html += '</div></div>';
    return html;
  }

  function myHomeworksHtml(state) {
    if (state.loading) return '<div class="crs-card"><div class="crs-empty">正在加载我的作业…</div></div>';
    if (state.error) return '<div class="crs-card"><div class="crs-empty">' + esc(state.error) + '</div></div>';
    if (!state.myHomeworks.length) return '<div class="crs-card"><div class="crs-empty">你还没有提交过任何课程作业。</div></div>';

    var html = '<div class="crs-card"><h3>我的历史作业（永久只读回看）</h3>';
    state.myHomeworks.forEach(function (it) {
      html += '<article class="crs-peer-card">';
      html += '<div class="crs-actions-row"><strong>' + esc(it.courseTitle) + ' · ' + esc(it.lessonTitle) + '</strong>'
        + hwStatusBadge(it.status, it.gradeLevel)
        + (it.courseStatus === 'archived' || it.lessonStatus === 'archived' ? '<span class="crs-badge crs-badge--archived">课程/课时已归档</span>' : '')
        + '</div>';
      html += '<div class="crs-lesson-meta">累计提交 ' + esc(it.lastAllocatedAttemptNo) + ' 轮 · 最近更新 ' + esc(fmtTime(it.lastGradedAt || it.lastSubmittedAt || it.updatedAt)) + '</div>';
      html += '<div class="crs-actions-row"><button type="button" class="crs-pill-btn crs-pill-btn--primary" data-crs-act="open-my-hw" data-homework-id="' + esc(it.id) + '">查看全部提交与评语</button></div>';
      html += '</article>';
    });
    html += '</div>';
    return html;
  }

  function myHomeworkDetailHtml(state) {
    if (state.loading) return '<div class="crs-card"><div class="crs-empty">正在加载作业历史…</div></div>';
    if (state.error) return '<div class="crs-card"><div class="crs-empty">' + esc(state.error) + '</div></div>';
    if (!state.myHomeworkDetail || !state.myHomeworkDetail.homework) return '<div class="crs-card"><div class="crs-empty">作业不存在</div></div>';
    var hw = state.myHomeworkDetail.homework;
    var html = '<div class="crs-card">';
    html += '<div class="crs-actions-row"><button type="button" class="crs-pill-btn" data-crs-act="my-homeworks">← 返回我的作业</button>'
      + '<strong>' + esc(hw.courseTitle) + ' · ' + esc(hw.lessonTitle) + '</strong>'
      + hwStatusBadge(hw.status, hw.gradeLevel) + '</div>';
    if (hw.assignmentPromptMd) {
      html += '<div class="crs-notice-banner"><strong>题目快照</strong><div class="crs-markdown-body" id="crs-history-prompt-md"></div></div>';
    }
    html += attemptsHistoryHtml(hw, state.highlightAttemptNo, true);
    html += '</div>';
    return html;
  }

  function hydrateMarkdownAndEditor(root, state) {
    if (!global.CourseEditor) return;

    function hydrateAttempts(hw) {
      if (!hw || !hw.attempts) return;
      hw.attempts.forEach(function (att) {
        var attEl = root.querySelector('[data-crs-md-target="attempt-' + att.attemptNo + '"]');
        if (attEl) global.CourseEditor.renderMarkdown(attEl, att.contentMarkdown);
        (att.reviews || []).forEach(function (rev) {
          var revEl = root.querySelector('[data-crs-md-target="review-' + att.attemptNo + '-' + rev.versionNo + '"]');
          if (revEl) global.CourseEditor.renderMarkdown(revEl, rev.reviewMarkdown);
        });
      });

      if (state.highlightAttemptNo) {
        var hiCard = root.querySelector('[data-crs-attempt="' + state.highlightAttemptNo + '"]');
        if (hiCard) {
          if (typeof hiCard.scrollIntoView === 'function') {
            try { hiCard.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
          }
          global.CoursesPresenter.confirmNotificationRendered(state.highlightAttemptNo);
        }
      }
    }

    if (state.view === 'study' && state.lessonDetail) {
      var data = state.lessonDetail;
      if (state.activeTab === 'lecture') {
        destroyEditor();
        var lecEl = root.querySelector('#crs-lesson-lecture-md');
        if (lecEl) {
          global.CourseEditor.renderMarkdown(lecEl, data.lesson.lectureMarkdown || '（本节暂无图文讲义）');
          attachLectureHeadingAnchors(lecEl, data.lesson.audioPpt);
        }
      } else if (state.activeTab === 'homework') {
        var promptEl = root.querySelector('#crs-lesson-prompt-md');
        if (promptEl) global.CourseEditor.renderMarkdown(promptEl, data.lesson.assignmentPromptMd || '（无附加题目说明）');
        hydrateAttempts(data.myHomework);

        var editorHost = root.querySelector('#crs-student-editor-host');
        if (editorHost) {
          var key = state.activeCourseId + ':' + state.activeLessonId + ':' + (data.myHomework ? data.myHomework.studentRevision : 0);
          destroyEditor();
          activeEditorKey = key;
          global.CourseEditor.mount(editorHost, {
            initialMarkdown: state.draftText,
            placeholder: '在这里编写你的课后作业，支持 Markdown 排版与直接粘贴截图…',
            onChange: function (val) { state.draftText = val; },
          }).then(function (inst) {
            if (activeEditorKey === key) activeEditor = inst;
            else inst.destroy();
          }).catch(function () {});
        } else {
          destroyEditor();
        }
      } else if (state.activeTab === 'peers') {
        destroyEditor();
        if (state.peerDetail) {
          var cEl = root.querySelector('#crs-peer-detail-content');
          var rEl = root.querySelector('#crs-peer-detail-review');
          if (cEl) global.CourseEditor.renderMarkdown(cEl, state.peerDetail.contentMarkdown);
          if (rEl && state.peerDetail.latestReview) {
            global.CourseEditor.renderMarkdown(rEl, state.peerDetail.latestReview.reviewMarkdown);
          }
        }
      }
    } else if (state.view === 'my-homework-detail' && state.myHomeworkDetail && state.myHomeworkDetail.homework) {
      destroyEditor();
      var hpEl = root.querySelector('#crs-history-prompt-md');
      if (hpEl) global.CourseEditor.renderMarkdown(hpEl, state.myHomeworkDetail.homework.assignmentPromptMd);
      hydrateAttempts(state.myHomeworkDetail.homework);
    } else {
      destroyEditor();
    }
  }

  function attachLectureHeadingAnchors(container, ap) {
    if (!container || !ap || !Array.isArray(ap.handoutAnchors) || !ap.handoutAnchors.length) return;
    var anchorMap = new Map();
    ap.handoutAnchors.forEach(function (a) {
      if (a && a.heading) anchorMap.set(String(a.heading).trim(), a);
    });
    container.querySelectorAll('h2, h3').forEach(function (hEl) {
      var text = String(hEl.textContent || '').trim();
      var anchor = anchorMap.get(text);
      if (!anchor) return;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crs-pill-btn crs-btn-sm crs-ap-anchor-btn';
      btn.setAttribute('data-crs-act', 'ap-seek');
      btn.setAttribute('data-sec', String(anchor.startSec));
      btn.textContent = '▶ ' + fmtSec(anchor.startSec) + ' · P' + anchor.slideIndex;
      hEl.appendChild(document.createTextNode(' '));
      hEl.appendChild(btn);
    });
  }

  function apFindSlideAt(slides, sec) {
    var idx = 1;
    for (var i = 0; i < slides.length; i++) {
      if (sec >= Number(slides[i].startSec || 0)) idx = Number(slides[i].index);
      else break;
    }
    return idx;
  }

  function apUpdateSlideDom(root, slides, idx) {
    var s = slides.find(function (x) { return Number(x.index) === Number(idx); }) || slides[0];
    if (!s) return;
    apRuntime.currentSlideIdx = Number(s.index);
    var img = root.querySelector('#crs-ap-slide-img');
    if (img && img.getAttribute('src') !== s.imageUrl) img.setAttribute('src', s.imageUrl);
    var lbl = root.querySelector('#crs-ap-slide-label');
    if (lbl) lbl.textContent = '第 ' + s.index + ' / ' + slides.length + ' 页 · ' + s.title;
    root.querySelectorAll('.crs-ap-thumb').forEach(function (el) {
      el.classList.toggle('active', Number(el.getAttribute('data-slide-idx')) === Number(s.index));
    });
    var desync = root.querySelector('#crs-ap-desync');
    var isDesync = !apRuntime.autoSync && apRuntime.currentSlideIdx !== apRuntime.audioSlideIdx;
    if (desync) desync.classList.toggle('is-open', isDesync);
    var mn = root.querySelector('#crs-ap-manual-num');
    var an = root.querySelector('#crs-ap-audio-num');
    if (mn) mn.textContent = String(apRuntime.currentSlideIdx);
    if (an) an.textContent = String(apRuntime.audioSlideIdx);
    // 预加载下 1 页 2K PPT
    var nextSlide = slides.find(function (x) { return Number(x.index) === Number(s.index) + 1; });
    if (nextSlide && typeof global.Image === 'function') {
      var pre = new global.Image();
      pre.src = nextSlide.imageUrl;
    }
  }

  function apFlushQueue() {
    if (apRuntime.isAppending || !apRuntime.sourceBuffer || apRuntime.sourceBuffer.updating || !apRuntime.appendQueue.length) return;
    if (!apRuntime.mediaSource || apRuntime.mediaSource.readyState !== 'open') return;
    var item = apRuntime.appendQueue.shift();
    apRuntime.isAppending = true;
    try {
      apRuntime.sourceBuffer.appendBuffer(item.buf);
    } catch (_) {
      apRuntime.isAppending = false;
    }
  }

  function apEnsureSegments(ap, sec, root) {
    if (!apRuntime.sourceBuffer || !ap || !Array.isArray(ap.segments) || !ap.segments.length) return;
    var baseIdx = 0;
    for (var i = 0; i < ap.segments.length; i++) {
      if (sec < Number(ap.segments[i].endSec || 0)) { baseIdx = i; break; }
      baseIdx = i;
    }
    var want = [baseIdx, baseIdx + 1, baseIdx + 2].filter(function (k) { return k >= 0 && k < ap.segments.length; });
    want.forEach(function (idx) {
      if (apRuntime.loadedSegs.has(idx) || apRuntime.inFlightSegs.has(idx)) return;
      apRuntime.inFlightSegs.add(idx);
      var seg = ap.segments[idx];
      global.CoursesApi.fetchMediaBuffer(seg.url).then(function (buf) {
        apRuntime.inFlightSegs.delete(idx);
        apRuntime.loadedSegs.add(idx);
        apRuntime.totalFetchedBytes += buf.byteLength;
        apRuntime.appendQueue.push({ buf: buf, idx: idx });
        apFlushQueue();
        var st = root && root.querySelector('#crs-ap-stream-stat');
        if (st) {
          var kb = Math.round(apRuntime.totalFetchedBytes / 1024);
          st.textContent = '⚡ 10s 分片流：已按需缓冲 ' + apRuntime.loadedSegs.size + '/' + ap.segmentCount + ' 片（' + (kb >= 1024 ? (kb / 1024).toFixed(2) + ' MB' : kb + ' KB') + '）';
        }
      }).catch(function () { apRuntime.inFlightSegs.delete(idx); });
    });
  }

  function apSeekTo(root, state, sec, autoPlay) {
    var ap = state.lessonDetail && state.lessonDetail.lesson && state.lessonDetail.lesson.audioPpt;
    if (!ap || !apRuntime.audioEl) return;
    var target = Math.max(0, Math.min(Number(ap.durationSec || 0), Number(sec) || 0));
    (state.exercises || []).forEach(function (ex) {
      if (Number(ex.triggerSec || 0) > target + 1) apRuntime.triggeredExIds.delete(ex.id);
    });
    apEnsureSegments(ap, target, root);
    apRuntime.audioEl.currentTime = target;
    apRuntime.audioSlideIdx = apFindSlideAt(ap.slides || [], target);
    if (apRuntime.autoSync) apUpdateSlideDom(root, ap.slides || [], apRuntime.audioSlideIdx);
    var rng = root.querySelector('#crs-ap-range');
    if (rng) rng.value = String(Math.floor(target));
    var tm = root.querySelector('#crs-ap-time');
    if (tm) tm.textContent = fmtSec(target) + ' / ' + fmtSec(ap.durationSec);
    if (autoPlay) apRuntime.audioEl.play().catch(function () {});
  }

  function syncExerciseDrawerUi(state) {
    var hasEx = state && state.view === 'study'
      && state.lessonDetail && state.lessonDetail.lesson
      && state.lessonDetail.lesson.deliveryMode === 'audio_ppt'
      && Array.isArray(state.exercises) && state.exercises.length > 0;
    if (!hasEx) {
      if (exDrawer.fabEl || exDrawer.drawerEl) destroyExerciseDrawer();
      return;
    }
    var done = state.exercises.filter(function (x) { return x && x.submitted; }).length;
    var total = state.exercises.length;
    if (!exDrawer.fabEl && typeof document !== 'undefined' && document.body) {
      var fab = document.createElement('button');
      fab.type = 'button';
      fab.id = 'crs-ex-fab';
      fab.className = 'crs-ex-fab';
      fab.setAttribute('aria-controls', 'crs-ex-drawer');
      fab.setAttribute('aria-expanded', 'false');
      fab.addEventListener('click', function () {
        var curState = global.CoursesPresenter && global.CoursesPresenter.state;
        if (!curState || !Array.isArray(curState.exercises) || !curState.exercises.length) return;
        if (exDrawer.open) {
          closeExerciseDrawer(false);
          return;
        }
        var target = curState.exercises.find(function (x) { return x.id === exDrawer.activeExId; })
          || curState.exercises.find(function (x) { return !x.submitted; })
          || curState.exercises[0];
        if (target) openInlineExerciseModal(target, curState, false);
      });
      document.body.appendChild(fab);
      exDrawer.fabEl = fab;
    }
    if (exDrawer.fabEl) {
      exDrawer.fabEl.textContent = '课中作业 ' + done + '/' + total;
      exDrawer.fabEl.setAttribute('aria-expanded', exDrawer.open ? 'true' : 'false');
    }
    if (exDrawer.open && exDrawer.drawerEl) {
      var pills = exDrawer.drawerEl.querySelectorAll('.crs-ex-drawer-tab');
      pills.forEach(function (pill) {
        var pid = pill.getAttribute('data-ex-id');
        var exItem = state.exercises.find(function (x) { return x.id === pid; });
        if (!exItem) return;
        pill.classList.toggle('is-done', !!exItem.submitted);
        pill.classList.toggle('active', pid === exDrawer.activeExId);
      });
    }
  }

  function ensureExerciseDrawerShell() {
    if (exDrawer.drawerEl) return exDrawer.drawerEl;
    var wrap = document.createElement('div');
    wrap.id = 'crs-ex-drawer';
    wrap.className = 'crs-ex-drawer';
    wrap.hidden = true;
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'false');
    wrap.setAttribute('aria-label', '课中作业抽屉');
    var panel = document.createElement('aside');
    panel.className = 'crs-ex-drawer-panel';
    wrap.appendChild(panel);
    document.body.appendChild(wrap);
    exDrawer.drawerEl = wrap;

    if (!exDrawer.keyBound) {
      exDrawer.keyBound = true;
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && exDrawer.open) {
          closeExerciseDrawer(false);
        }
      });
    }
    return wrap;
  }

  function mountDrawerRichEditor(container, initialMd, placeholderText, onValChange) {
    var host = document.createElement('div');
    host.className = 'crs-ex-editor-host';
    container.appendChild(host);
    var holder = { value: String(initialMd || '') };
    var seq = ++exDrawer.editorSeq;
    if (global.CourseEditor && typeof global.CourseEditor.mount === 'function') {
      global.CourseEditor.mount(host, {
        initialMarkdown: holder.value,
        placeholder: placeholderText || '支持加粗、列表、表格与直接粘贴截图…',
        onChange: function (val) {
          holder.value = String(val == null ? '' : val);
          if (typeof onValChange === 'function') onValChange(holder.value);
        },
      }).then(function (inst) {
        if (exDrawer.editorSeq === seq && exDrawer.open) {
          exDrawer.editor = inst;
        } else if (inst && typeof inst.destroy === 'function') {
          inst.destroy();
        }
      }).catch(function () {});
    } else {
      var ta = document.createElement('textarea');
      ta.className = 'crs-textarea';
      ta.rows = 5;
      ta.value = holder.value;
      ta.placeholder = placeholderText || '写下你的作答内容…';
      ta.addEventListener('input', function () {
        holder.value = ta.value;
        if (typeof onValChange === 'function') onValChange(holder.value);
      });
      host.appendChild(ta);
    }
    return function () {
      if (exDrawer.editor && typeof exDrawer.editor.getValue === 'function') {
        holder.value = String(exDrawer.editor.getValue() || '');
      }
      return holder.value.trim();
    };
  }

  function openInlineExerciseModal(ex, state, fromAuto) {
    if (!ex || typeof document === 'undefined' || !document.body) return;
    if (exDrawer.open && exDrawer.activeExId && exDrawer.activeExId !== ex.id) {
      cacheActiveDrawerDraft();
    }
    destroyDrawerEditor();

    exDrawer.open = true;
    exDrawer.activeExId = ex.id;
    apRuntime.modalOpen = true;
    if (fromAuto) {
      exDrawer.wasPlaying = !!(apRuntime.audioEl && !apRuntime.audioEl.paused) || true;
      if (apRuntime.audioEl) apRuntime.audioEl.pause();
    } else {
      exDrawer.wasPlaying = false;
    }

    var shell = ensureExerciseDrawerShell();
    shell.hidden = false;
    if (exDrawer.fabEl) exDrawer.fabEl.setAttribute('aria-expanded', 'true');
    var panel = shell.querySelector('.crs-ex-drawer-panel');
    panel.innerHTML = '';

    // 顶栏：标题 + 跳到讲解处 + 收起抽屉
    var head = document.createElement('div');
    head.className = 'crs-ex-drawer-head';
    var titleWrap = document.createElement('div');
    titleWrap.className = 'crs-ex-drawer-title-wrap';
    var h3 = document.createElement('h3');
    h3.className = 'crs-ex-drawer-title';
    h3.textContent = (ex.badge ? ex.badge + ' · ' : '') + ex.title;
    titleWrap.appendChild(h3);
    var headHint = document.createElement('div');
    headHint.className = 'crs-lesson-meta';
    headHint.textContent = '右侧抽屉不遮挡 PPT；可随时收起查看课件，草稿自动保留，支持加粗/表格/粘贴截图';
    titleWrap.appendChild(headHint);
    head.appendChild(titleWrap);

    var headBtns = document.createElement('div');
    headBtns.className = 'crs-actions-row';
    var jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'crs-pill-btn crs-btn-sm';
    jumpBtn.textContent = '跳到讲解处';
    jumpBtn.addEventListener('click', function () {
      var pageRoot = document.getElementById('courses-page-body');
      var curState = global.CoursesPresenter && global.CoursesPresenter.state;
      if (pageRoot && curState) apSeekTo(pageRoot, curState, Math.max(0, Number(ex.triggerSec || 0) - 5), true);
    });
    headBtns.appendChild(jumpBtn);

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'crs-pill-btn crs-btn-sm';
    closeBtn.setAttribute('data-crs-drawer-act', 'collapse');
    closeBtn.textContent = '收起 ▸';
    closeBtn.addEventListener('click', function () { closeExerciseDrawer(false); });
    headBtns.appendChild(closeBtn);
    head.appendChild(headBtns);
    panel.appendChild(head);

    // 题目切换条（1..N）
    var allEx = (state && Array.isArray(state.exercises)) ? state.exercises : [ex];
    if (allEx.length > 1) {
      var tabsBar = document.createElement('div');
      tabsBar.className = 'crs-ex-drawer-tabs';
      allEx.forEach(function (item, idx) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'crs-ex-drawer-tab' + (item.id === ex.id ? ' active' : '') + (item.submitted ? ' is-done' : '');
        b.setAttribute('data-ex-id', item.id);
        b.textContent = (item.submitted ? '✓ ' : '') + '第' + (idx + 1) + '题';
        b.addEventListener('click', function () {
          var curState = global.CoursesPresenter && global.CoursesPresenter.state;
          var nextEx = (curState && curState.exercises || allEx).find(function (x) { return x.id === item.id; }) || item;
          openInlineExerciseModal(nextEx, curState || state, false);
        });
        tabsBar.appendChild(b);
      });
      panel.appendChild(tabsBar);
    }

    // 主体滚动区
    var body = document.createElement('div');
    body.className = 'crs-ex-drawer-body crs-ex-modal-body';

    var promptP = document.createElement('p');
    promptP.className = 'crs-ex-prompt';
    promptP.textContent = ex.prompt || '';
    body.appendChild(promptP);

    if (Array.isArray(ex.liveData) && ex.liveData.length) {
      ex.liveData.forEach(function (ld) {
        var ldBanner = document.createElement('div');
        ldBanner.className = 'crs-notice-banner crs-notice-banner--ok';
        ldBanner.textContent = '🏦 ' + ld.label + '：' + ld.value + (ld.subtext ? ('（' + ld.subtext + '）') : '');
        body.appendChild(ldBanner);
      });
    }

    var hasModalSecLinks = Array.isArray(ex.securityLinks) && ex.securityLinks.length;
    var hasModalSiteLinks = Array.isArray(ex.siteLinks) && ex.siteLinks.length;
    if (hasModalSecLinks || hasModalSiteLinks) {
      var linksBox = document.createElement('div');
      linksBox.className = 'crs-ex-sec-links-box';
      var linksHint = document.createElement('div');
      linksHint.className = 'crs-lesson-meta';
      linksHint.textContent = hasModalSecLinks
        ? '📊 直接在本站查看个股证券分析与三大报表（新标签打开，不中断听课）：'
        : '📊 直接在本站查看实时市场数据（新标签打开，不中断听课）：';
      linksBox.appendChild(linksHint);
      var linksRow = document.createElement('div');
      linksRow.className = 'crs-ex-sec-links';
      if (hasModalSecLinks) {
        ex.securityLinks.forEach(function (lk) {
          var a = document.createElement('a');
          a.className = 'crs-pill-btn crs-btn-sm';
          a.href = '/?main=stock-analysis&code=' + encodeURIComponent(lk.code);
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = '📈 ' + lk.label + '（' + lk.code + '）↗';
          linksRow.appendChild(a);
        });
      }
      if (hasModalSiteLinks) {
        ex.siteLinks.forEach(function (sl) {
          var sa = document.createElement('a');
          sa.className = 'crs-pill-btn crs-btn-sm';
          sa.href = '/?main=' + encodeURIComponent(sl.page);
          sa.target = '_blank';
          sa.rel = 'noopener noreferrer';
          sa.textContent = '📊 ' + sl.label + ' ↗';
          linksRow.appendChild(sa);
        });
      }
      linksBox.appendChild(linksRow);
      body.appendChild(linksBox);
    }

    var ans = exDrawer.draftCache[ex.id] || ex.answer || {};
    var getAnswerFn = function () { return {}; };

    if (ex.type === 'checklist') {
      var selSet = new Set(Array.isArray(ans.selected) ? ans.selected : []);
      var grid = document.createElement('div');
      grid.className = 'crs-ex-check-grid';
      (ex.options || []).forEach(function (opt) {
        var lbl = document.createElement('label');
        lbl.className = 'crs-ex-chip';
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = opt;
        cb.checked = selSet.has(opt);
        lbl.appendChild(cb);
        lbl.appendChild(document.createTextNode(' ' + opt));
        grid.appendChild(lbl);
      });
      body.appendChild(grid);
      var otherInp = document.createElement('input');
      otherInp.className = 'crs-input';
      otherInp.value = ans.other || '';
      otherInp.placeholder = ex.otherPlaceholder || '其他补充…';
      body.appendChild(otherInp);
      getAnswerFn = function () {
        var picked = [];
        grid.querySelectorAll('input:checked').forEach(function (c) { picked.push(c.value); });
        return { selected: picked, other: otherInp.value.trim() };
      };
    } else if (ex.type === 'dice_game') {
      var v = ex.assignedVariant || {};
      var box = document.createElement('div');
      box.className = 'crs-notice-banner';
      box.textContent = '🎲 ' + (v.desc || '');
      body.appendChild(box);
      var choiceWrap = document.createElement('div');
      choiceWrap.className = 'crs-ex-choices';
      (ex.choices || ['玩', '不玩']).forEach(function (ch) {
        var lbl = document.createElement('label');
        lbl.className = 'crs-ex-chip';
        var rad = document.createElement('input');
        rad.type = 'radio';
        rad.name = 'crs-dice-choice';
        rad.value = ch;
        rad.checked = ans.choice === ch;
        lbl.appendChild(rad);
        lbl.appendChild(document.createTextNode(' ' + ch));
        choiceWrap.appendChild(lbl);
      });
      body.appendChild(choiceWrap);
      var getDiceMd = mountDrawerRichEditor(body, ans.reason || '', ex.reasonPlaceholder || '写下你的判断理由（支持排版与粘贴截图）…');
      if (ex.submitted && v.expected) {
        var rev = document.createElement('div');
        rev.className = 'crs-notice-banner crs-notice-banner--ok';
        rev.textContent = v.expected;
        body.appendChild(rev);
      }
      getAnswerFn = function () {
        var sel = choiceWrap.querySelector('input:checked');
        return { variantKey: v.key || '', choice: sel ? sel.value : '', reason: getDiceMd() };
      };
    } else if (ex.type === 'return_survey') {
      var rateInp = document.createElement('input');
      rateInp.className = 'crs-input';
      rateInp.value = ans.rate || '';
      rateInp.placeholder = '输入你认为适当的年化收益率，例如：8% 或 10%';
      body.appendChild(rateInp);
      var getSurveyMd = mountDrawerRichEditor(body, ans.reason || '', ex.reasonPlaceholder || '写下你的理由（支持排版与粘贴截图）…');
      getAnswerFn = function () { return { rate: rateInp.value.trim(), reason: getSurveyMd() }; };
    } else if (ex.type === 'classify_from_ex1') {
      var ex1 = (state.exercises || []).find(function (x) { return x.type === 'checklist'; });
      var items = (ex1 && ex1.answer && Array.isArray(ex1.answer.selected)) ? ex1.answer.selected.slice() : [];
      if (ex1 && ex1.answer && ex1.answer.other) {
        ex1.answer.other.split(/[，,、\s]+/).forEach(function (t) { if (t.trim()) items.push(t.trim()); });
      }
      if (!items.length) items = ['买基金', '余额宝', '股票', '债券'];
      var clsState = Object.assign({}, ans.classification || {});
      var rowsDiv = document.createElement('div');
      items.forEach(function (it) {
        var row = document.createElement('div');
        row.className = 'crs-ex-cls-row';
        var nm = document.createElement('strong');
        nm.textContent = it;
        var sel = document.createElement('select');
        sel.className = 'crs-select';
        sel.setAttribute('data-cls-item', it);
        [['', '请选择分类'], ['investment', '✅ 投资'], ['speculation', '🎲 投机']].forEach(function (pair) {
          var o = document.createElement('option');
          o.value = pair[0];
          o.textContent = pair[1];
          if (clsState[it] === pair[0]) o.selected = true;
          sel.appendChild(o);
        });
        row.appendChild(nm);
        row.appendChild(sel);
        rowsDiv.appendChild(row);
      });
      body.appendChild(rowsDiv);
      var getClsMd = mountDrawerRichEditor(body, ans.note || '', ex.notePlaceholder || '写下复盘体会（支持排版与粘贴截图）…');
      getAnswerFn = function () {
        var cls = {};
        rowsDiv.querySelectorAll('select[data-cls-item]').forEach(function (s) {
          if (s.value) cls[s.getAttribute('data-cls-item')] = s.value;
        });
        return { classification: cls, note: getClsMd() };
      };
    } else if (ex.type === 'single_choice') {
      var scWrap = document.createElement('div');
      scWrap.className = 'crs-ex-choices';
      (ex.choices || []).forEach(function (ch) {
        var lbl = document.createElement('label');
        lbl.className = 'crs-ex-chip';
        var rad = document.createElement('input');
        rad.type = 'radio';
        rad.name = 'crs-single-choice';
        rad.value = ch;
        rad.checked = ans.choice === ch;
        lbl.appendChild(rad);
        lbl.appendChild(document.createTextNode(' ' + ch));
        scWrap.appendChild(lbl);
      });
      body.appendChild(scWrap);
      var getScMd = mountDrawerRichEditor(body, ans.reason || '', ex.reasonPlaceholder || '写下你的判断依据或算账过程（支持加粗、列表、表格与粘贴截图）…');
      getAnswerFn = function () {
        var sel = scWrap.querySelector('input:checked');
        return { choice: sel ? sel.value : '', reason: getScMd() };
      };
    } else {
      var getFreeMd = mountDrawerRichEditor(body, ans.text || ans.reason || '', ex.placeholder || ex.reasonPlaceholder || '写下你的作答内容（支持加粗、列表、表格与粘贴截图）…');
      getAnswerFn = function () {
        return { text: getFreeMd() };
      };
    }

    exDrawer.getAnswerFn = getAnswerFn;
    panel.appendChild(body);

    // 底部操作栏
    var foot = document.createElement('div');
    foot.className = 'crs-ex-drawer-foot';
    var keepBtn = document.createElement('button');
    keepBtn.type = 'button';
    keepBtn.className = 'crs-pill-btn';
    keepBtn.textContent = '收起继续看课';
    keepBtn.addEventListener('click', function () { closeExerciseDrawer(true); });
    foot.appendChild(keepBtn);

    var saveCluster = document.createElement('div');
    saveCluster.className = 'crs-actions-row';

    var saveOnlyBtn = document.createElement('button');
    saveOnlyBtn.type = 'button';
    saveOnlyBtn.className = 'crs-pill-btn';
    saveOnlyBtn.textContent = '保存本题';
    saveOnlyBtn.addEventListener('click', function () {
      var payload = getAnswerFn();
      apRuntime.triggeredExIds.add(ex.id);
      delete exDrawer.draftCache[ex.id];
      global.CoursesPresenter.saveExerciseAnswer(ex.id, payload, true).then(function (res) {
        if (res && res.exercise && exDrawer.open && exDrawer.activeExId === ex.id) {
          openInlineExerciseModal(res.exercise, global.CoursesPresenter.state, false);
        }
      });
    });
    saveCluster.appendChild(saveOnlyBtn);

    var savePlayBtn = document.createElement('button');
    savePlayBtn.type = 'button';
    savePlayBtn.className = 'crs-pill-btn crs-pill-btn--primary';
    savePlayBtn.textContent = '保存并继续播放 ▶';
    savePlayBtn.addEventListener('click', function () {
      var payload = getAnswerFn();
      apRuntime.triggeredExIds.add(ex.id);
      delete exDrawer.draftCache[ex.id];
      global.CoursesPresenter.saveExerciseAnswer(ex.id, payload, true).then(function () {
        closeExerciseDrawer(false);
        if (apRuntime.audioEl) apRuntime.audioEl.play().catch(function () {});
      });
    });
    saveCluster.appendChild(savePlayBtn);

    foot.appendChild(saveCluster);
    panel.appendChild(foot);
  }

  function hydrateAudioPptPlayer(root, state) {
    if (state.view !== 'study' || !state.lessonDetail || !state.lessonDetail.lesson || !state.lessonDetail.lesson.audioPpt) {
      if (apRuntime.lessonKey) destroyAudioPptRuntime();
      return;
    }
    var ap = state.lessonDetail.lesson.audioPpt;
    var key = String(state.activeCourseId) + ':' + String(state.activeLessonId);
    if (apRuntime.lessonKey !== key) {
      destroyAudioPptRuntime();
      apRuntime.lessonKey = key;
      var audioEl = document.createElement('audio');
      audioEl.preload = 'none';
      apRuntime.audioEl = audioEl;

      if (global.MediaSource && typeof global.MediaSource.isTypeSupported === 'function' && global.MediaSource.isTypeSupported(ap.codec)) {
        var ms = new global.MediaSource();
        apRuntime.mediaSource = ms;
        audioEl.src = URL.createObjectURL(ms);
        ms.addEventListener('sourceopen', function () {
          try {
            ms.duration = Number(ap.durationSec || 0);
            var sb = ms.addSourceBuffer(ap.codec);
            sb.mode = 'segments';
            apRuntime.sourceBuffer = sb;
            sb.addEventListener('updateend', function () {
              apRuntime.isAppending = false;
              apFlushQueue();
            });
            global.CoursesApi.fetchMediaBuffer(ap.initUrl).then(function (buf) {
              apRuntime.totalFetchedBytes += buf.byteLength;
              apRuntime.appendQueue.push({ buf: buf, idx: -1 });
              apFlushQueue();
              apEnsureSegments(ap, 0, document.getElementById('courses-page-body'));
            }).catch(function () {});
          } catch (_) {}
        });
      } else if (audioEl.canPlayType && audioEl.canPlayType('application/vnd.apple.mpegurl')) {
        audioEl.src = ap.playlistUrl;
      }

      audioEl.addEventListener('play', function () {
        var b = document.getElementById('crs-ap-play-btn');
        if (b) {
          b.innerHTML = apPlayIconSvg(true);
          b.setAttribute('data-state', 'playing');
          b.setAttribute('aria-label', '暂停播放');
        }
      });
      audioEl.addEventListener('pause', function () {
        var b = document.getElementById('crs-ap-play-btn');
        if (b) {
          b.innerHTML = apPlayIconSvg(false);
          b.setAttribute('data-state', 'paused');
          b.setAttribute('aria-label', '开始播放');
        }
      });
      audioEl.addEventListener('timeupdate', function () {
        var cur = audioEl.currentTime || 0;
        var pageRoot = document.getElementById('courses-page-body');
        var curState = global.CoursesPresenter && global.CoursesPresenter.state;
        var curAp = curState && curState.lessonDetail && curState.lessonDetail.lesson && curState.lessonDetail.lesson.audioPpt;
        if (!curAp || !pageRoot) return;
        apEnsureSegments(curAp, cur, pageRoot);
        var tm = pageRoot.querySelector('#crs-ap-time');
        if (tm) tm.textContent = fmtSec(cur) + ' / ' + fmtSec(curAp.durationSec);
        var rng = pageRoot.querySelector('#crs-ap-range');
        if (rng) rng.value = String(Math.floor(cur));
        var qaLbl = pageRoot.querySelector('#crs-qa-attach-label');
        if (qaLbl) qaLbl.textContent = fmtSec(cur) + ' · PPT 第 ' + apRuntime.currentSlideIdx + ' 页';

        apRuntime.audioSlideIdx = apFindSlideAt(curAp.slides || [], cur);
        if (apRuntime.autoSync && apRuntime.audioSlideIdx !== apRuntime.currentSlideIdx) {
          apUpdateSlideDom(pageRoot, curAp.slides || [], apRuntime.audioSlideIdx);
        }
        if (apRuntime.autoPauseEx && !apRuntime.modalOpen && Array.isArray(curState.exercises)) {
          for (var i = 0; i < curState.exercises.length; i++) {
            var ex = curState.exercises[i];
            if (!apRuntime.triggeredExIds.has(ex.id) && cur >= Number(ex.triggerSec) && cur <= Number(ex.triggerSec) + 2.2) {
              apRuntime.triggeredExIds.add(ex.id);
              openInlineExerciseModal(ex, curState, true);
              break;
            }
          }
        }
      });
    }
    var stEl = root.querySelector('#crs-ap-stream-stat');
    if (stEl && apRuntime.loadedSegs.size > 0) {
      var kb = Math.round(apRuntime.totalFetchedBytes / 1024);
      stEl.textContent = '⚡ 10s 分片流：已按需缓冲 ' + apRuntime.loadedSegs.size + '/' + ap.segmentCount + ' 片（' + (kb >= 1024 ? (kb / 1024).toFixed(2) + ' MB' : kb + ' KB') + '）';
    }
  }

  function showPeerPreviewModal(state) {
    var md = activeEditor ? activeEditor.getValue() : state.draftText;
    var hw = state.lessonDetail && state.lessonDetail.myHomework;
    var masked = (hw && hw.maskedAuthorName) || '同课同学（脱敏昵称）';
    var content = document.createElement('div');
    var note = document.createElement('div');
    note.className = 'crs-notice-banner crs-notice-banner--warn';
    note.textContent = '这是本节作业完结开放互看后，其他同课同学看到的预览效果（展示昵称：' + masked + '）。请检查正文与截图中是否含个人敏感信息。';
    var body = document.createElement('div');
    body.className = 'crs-markdown-body';
    if (global.CourseEditor) global.CourseEditor.renderMarkdown(body, md || '（当前正文为空）');
    content.appendChild(note);
    content.appendChild(body);
    if (typeof global.projectModal === 'function') {
      global.projectModal({
        title: '同学互看视角预览',
        wide: true,
        buildContent: function (bodyEl) { bodyEl.appendChild(content); },
        confirmText: '关闭预览',
        hideCancel: true,
      });
    } else if (typeof global.showToast === 'function') {
      global.showToast('同学互看视角展示昵称：' + masked);
    }
  }

  function render() {
    var root = document.getElementById('courses-page-body');
    if (!root || !global.CoursesPresenter) return;
    bindEvents(root);
    var state = global.CoursesPresenter.state;
    var html = '<div class="crs-shell">' + headerBarHtml(state);
    if (state.view === 'catalog') html += catalogHtml(state);
    else if (state.view === 'study') html += studyHtml(state);
    else if (state.view === 'my-homeworks') html += myHomeworksHtml(state);
    else if (state.view === 'my-homework-detail') html += myHomeworkDetailHtml(state);
    html += '</div>';
    root.innerHTML = html;
    hydrateAudioPptPlayer(root, state);
    hydrateMarkdownAndEditor(root, state);
    syncExerciseDrawerUi(state);
  }

  function syncUrl(push) {
    if (!push || !global.CoursesPresenter) return;
    var state = global.CoursesPresenter.state;
    var params = new URLSearchParams();
    params.set('main', 'courses');
    if (state.view === 'my-homeworks') {
      params.set('sub', 'my-homeworks');
    } else if (state.view === 'my-homework-detail' && state.myHomeworkDetail && state.myHomeworkDetail.homework) {
      params.set('sub', 'my-homeworks');
      params.set('homework', state.myHomeworkDetail.homework.id);
    } else if (state.view === 'study' && state.activeCourseId) {
      params.set('course', state.activeCourseId);
      if (state.activeLessonId) params.set('lesson', state.activeLessonId);
      if (state.activeTab && state.activeTab !== 'lecture') params.set('tab', state.activeTab);
    }
    var url = '/?' + params.toString();
    if (global.location.pathname + global.location.search !== url) {
      history.pushState(null, '', url);
    }
  }

  function bindEvents(root) {
    if (root.__crsBound) return;
    root.__crsBound = true;
    root.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-crs-act]');
      if (!btn || !root.contains(btn)) return;
      var act = btn.getAttribute('data-crs-act');
      var P = global.CoursesPresenter;
      var state = P.state;

      if (act === 'catalog') { P.loadCatalog(); syncUrl(true); return; }
      if (act === 'my-homeworks') { P.loadMyHomeworks(); return; }
      if (act === 'open-course') {
        P.openCourse(btn.getAttribute('data-course-id'), btn.getAttribute('data-lesson-id'));
        return;
      }
      if (act === 'open-lesson') {
        state.syllabusMobileOpen = false;
        P.loadLesson(state.activeCourseId, btn.getAttribute('data-lesson-id'));
        return;
      }
      if (act === 'toggle-syllabus') {
        state.syllabusMobileOpen = !state.syllabusMobileOpen;
        var el = root.querySelector('#crs-syllabus');
        if (el) el.classList.toggle('is-collapsed-mobile', !state.syllabusMobileOpen);
        btn.textContent = state.syllabusMobileOpen ? '收起课程目录 ▲' : '展开课程目录 ▼';
        return;
      }
      if (act === 'tab') { P.switchTab(btn.getAttribute('data-tab')); return; }
      if (act === 'mark-complete') { P.toggleComplete(true); return; }
      if (act === 'mark-incomplete') { P.toggleComplete(false); return; }
      if (act === 'preview-peer-view') { showPeerPreviewModal(state); return; }
      if (act === 'save-draft') {
        var optEl = root.querySelector('#crs-draft-opt-out');
        P.saveDraft(activeEditor ? activeEditor.getValue() : state.draftText, optEl ? optEl.checked : state.draftOptOut);
        return;
      }
      if (act === 'submit-hw') {
        var optEl2 = root.querySelector('#crs-draft-opt-out');
        P.submitHomework(activeEditor ? activeEditor.getValue() : state.draftText, optEl2 ? optEl2.checked : state.draftOptOut);
        return;
      }
      if (act === 'withdraw-hw') { P.withdrawHomework(); return; }
      if (act === 'open-peer') { P.openPeerDetail(btn.getAttribute('data-homework-id')); return; }
      if (act === 'peer-back') { state.peerDetail = null; render(); return; }
      if (act === 'open-my-hw') { P.openMyHomeworkDetail(btn.getAttribute('data-homework-id')); return; }

      // 第三阶段：音频+2K PPT、随堂弹点、问答与讲师校准交互
      var curAp = state.lessonDetail && state.lessonDetail.lesson && state.lessonDetail.lesson.audioPpt;
      if (act === 'ap-toggle-play' && apRuntime.audioEl) {
        if (apRuntime.audioEl.paused) apRuntime.audioEl.play().catch(function () {});
        else apRuntime.audioEl.pause();
        return;
      }
      if (act === 'ap-skip' && apRuntime.audioEl) {
        var delta = Number(btn.getAttribute('data-delta') || 0);
        apSeekTo(root, state, (apRuntime.audioEl.currentTime || 0) + delta, !apRuntime.audioEl.paused);
        return;
      }
      if (act === 'ap-seek') {
        apSeekTo(root, state, Number(btn.getAttribute('data-sec') || 0), true);
        return;
      }
      if (act === 'ap-prev-slide' && curAp) {
        apRuntime.autoSync = false;
        apUpdateSlideDom(root, curAp.slides || [], Math.max(1, apRuntime.currentSlideIdx - 1));
        var sb1 = root.querySelector('#crs-ap-sync-btn');
        if (sb1) sb1.classList.remove('crs-pill-btn--primary');
        return;
      }
      if (act === 'ap-next-slide' && curAp) {
        var sls = curAp.slides || [];
        apRuntime.autoSync = false;
        apUpdateSlideDom(root, sls, Math.min(sls.length, apRuntime.currentSlideIdx + 1));
        var sb2 = root.querySelector('#crs-ap-sync-btn');
        if (sb2) sb2.classList.remove('crs-pill-btn--primary');
        return;
      }
      if (act === 'ap-toggle-sync' && curAp) {
        apRuntime.autoSync = !apRuntime.autoSync;
        btn.classList.toggle('crs-pill-btn--primary', apRuntime.autoSync);
        if (apRuntime.autoSync) apUpdateSlideDom(root, curAp.slides || [], apRuntime.audioSlideIdx);
        else apUpdateSlideDom(root, curAp.slides || [], apRuntime.currentSlideIdx);
        return;
      }
      if (act === 'ap-resume-sync' && curAp) {
        apRuntime.autoSync = true;
        var sb3 = root.querySelector('#crs-ap-sync-btn');
        if (sb3) sb3.classList.add('crs-pill-btn--primary');
        apUpdateSlideDom(root, curAp.slides || [], apRuntime.audioSlideIdx);
        return;
      }
      if (act === 'ap-jump-audio-to-slide' && curAp) {
        var curS = (curAp.slides || []).find(function (x) { return Number(x.index) === Number(apRuntime.currentSlideIdx); });
        apRuntime.autoSync = true;
        if (curS) apSeekTo(root, state, curS.startSec, true);
        return;
      }
      if (act === 'ap-select-slide' && curAp) {
        var pickIdx = Number(btn.getAttribute('data-slide-idx') || 1);
        var pickS = (curAp.slides || []).find(function (x) { return Number(x.index) === pickIdx; });
        if (apRuntime.autoSync && pickS) apSeekTo(root, state, pickS.startSec, !!(apRuntime.audioEl && !apRuntime.audioEl.paused));
        else apUpdateSlideDom(root, curAp.slides || [], pickIdx);
        return;
      }
      if (act === 'ap-zoom-slide' && curAp && typeof global.projectModal === 'function') {
        var zSlide = (curAp.slides || []).find(function (x) { return Number(x.index) === Number(apRuntime.currentSlideIdx); });
        if (zSlide) {
          global.projectModal({
            title: '第 ' + zSlide.index + ' 页 · ' + zSlide.title,
            wide: true,
            buildContent: function (bodyEl) {
              var im = document.createElement('img');
              im.className = 'crs-ap-zoom-img';
              im.src = zSlide.imageUrl;
              im.alt = zSlide.title;
              bodyEl.appendChild(im);
            },
            confirmText: '关闭',
            hideCancel: true,
          });
        }
        return;
      }
      if (act === 'open-inline-ex') {
        var exId = btn.getAttribute('data-ex-id');
        var foundEx = (state.exercises || []).find(function (x) { return x.id === exId; });
        if (foundEx) openInlineExerciseModal(foundEx, state, false);
        return;
      }
      if (act === 'sync-ex-to-hw') {
        P.syncExercisesToHomework();
        return;
      }
      if (act === 'qa-filter') {
        P.loadLessonQuestions(state.activeCourseId, state.activeLessonId, btn.getAttribute('data-filter'));
        return;
      }
      if (act === 'qa-submit') {
        var qaInp = root.querySelector('#crs-qa-input');
        var attachChk = root.querySelector('#crs-qa-attach-time');
        var attach = attachChk ? !!attachChk.checked : false;
        P.submitQuestion(
          qaInp ? qaInp.value : '',
          attach && apRuntime.audioEl ? Math.floor(apRuntime.audioEl.currentTime || 0) : null,
          attach ? apRuntime.currentSlideIdx : null
        );
        return;
      }
      if (act === 'qa-reply') {
        var qid = btn.getAttribute('data-question-id');
        var rInp = root.querySelector('[data-qa-reply-input="' + qid + '"]');
        P.replyQuestion(qid, rInp ? rInp.value : '');
        return;
      }
      if (act === 'qa-pin') {
        P.moderateQuestion(btn.getAttribute('data-question-id'), { isPinned: btn.getAttribute('data-pinned') === '1' });
        return;
      }
      if (act === 'qa-hide') {
        P.moderateQuestion(btn.getAttribute('data-question-id'), { status: 'hidden' });
        return;
      }
      if (act === 'cal-stamp-slide') {
        var sIdx = btn.getAttribute('data-slide-idx');
        var sInp = root.querySelector('input[data-cal-slide="' + sIdx + '"]');
        if (sInp && apRuntime.audioEl) sInp.value = String(Math.floor(apRuntime.audioEl.currentTime || 0));
        return;
      }
      if (act === 'cal-stamp-ex') {
        var eId = btn.getAttribute('data-ex-id');
        var eInp = root.querySelector('input[data-cal-ex="' + eId + '"]');
        if (eInp && apRuntime.audioEl) eInp.value = String(Math.floor(apRuntime.audioEl.currentTime || 0));
        return;
      }
      if (act === 'cal-save') {
        var calSlides = [];
        root.querySelectorAll('input[data-cal-slide]').forEach(function (inp) {
          calSlides.push({ index: Number(inp.getAttribute('data-cal-slide')), startSec: Number(inp.value || 0) });
        });
        var calExs = [];
        root.querySelectorAll('input[data-cal-ex]').forEach(function (inp) {
          calExs.push({ id: inp.getAttribute('data-cal-ex'), triggerSec: Number(inp.value || 0) });
        });
        P.saveTimelineCalibration({ slides: calSlides, exercises: calExs });
        return;
      }
    });

    root.addEventListener('input', function (e) {
      if (e.target && e.target.id === 'crs-ap-range' && global.CoursesPresenter) {
        apSeekTo(root, global.CoursesPresenter.state, Number(e.target.value || 0), !!(apRuntime.audioEl && !apRuntime.audioEl.paused));
      } else if (e.target && e.target.id === 'crs-tx-search') {
        apRuntime.transcriptKeyword = e.target.value || '';
        render();
      }
    });

    root.addEventListener('change', function (e) {
      if (e.target && e.target.id === 'crs-ap-speed' && apRuntime.audioEl) {
        apRuntime.audioEl.playbackRate = Number(e.target.value || 1);
        return;
      }
      if (e.target && e.target.id === 'crs-ap-autopause') {
        apRuntime.autoPauseEx = !!e.target.checked;
        return;
      }
      var el = e.target.closest('[data-crs-act="toggle-opt-out"]');
      if (el && root.contains(el)) {
        global.CoursesPresenter.togglePeerOptOut(
          !!el.checked,
          el.getAttribute('data-course-id'),
          el.getAttribute('data-lesson-id')
        );
      }
    });
  }

  global.coursesViewRender = render;
  global.coursesViewSyncUrl = syncUrl;
  global.loadCoursesPage = function () {
    if (global.CoursesPresenter) global.CoursesPresenter.enterFromUrl();
  };
})(window);
