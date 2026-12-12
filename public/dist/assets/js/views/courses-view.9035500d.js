// ========== 在线课程前台 View（role: view，0 网络，零内联事件/样式，2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §3.2、§5.2、§7.3。
(function (global) {
  'use strict';

  var activeEditor = null;
  var activeEditorKey = '';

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
    if (status === 'draft') return '<span class="crs-badge">草稿中</span>';
    return '';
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

  function playerHtml(lesson) {
    if (!lesson || !lesson.video || !lesson.video.embedUrl) return '';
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

  function homeworkTabHtml(state) {
    var data = state.lessonDetail;
    var lesson = data.lesson;
    var perms = data.permissions;
    var hw = data.myHomework;

    if (lesson.assignmentMode === 'none') {
      return '<div class="crs-empty">本课时未设置课后作业。</div>';
    }

    var html = '';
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

      html += playerHtml(lesson);

      html += '<div class="crs-tabs" role="tablist">';
      html += '<button type="button" class="crs-tab-btn' + (state.activeTab === 'lecture' ? ' active' : '') + '" data-crs-act="tab" data-tab="lecture">配套讲义</button>';
      if (lesson.assignmentMode !== 'none') {
        html += '<button type="button" class="crs-tab-btn' + (state.activeTab === 'homework' ? ' active' : '') + '" data-crs-act="tab" data-tab="homework">课后作业</button>';
        html += '<button type="button" class="crs-tab-btn' + (state.activeTab === 'peers' ? ' active' : '') + '" data-crs-act="tab" data-tab="peers">完结同学互看</button>';
      }
      html += '</div>';

      if (state.activeTab === 'lecture') {
        html += '<div class="crs-markdown-body" id="crs-lesson-lecture-md"></div>';
        html += caseLinksHtml(data.caseLinks);
      } else if (state.activeTab === 'homework') {
        html += homeworkTabHtml(state);
      } else if (state.activeTab === 'peers') {
        html += peersTabHtml(state);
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
        if (lecEl) global.CourseEditor.renderMarkdown(lecEl, data.lesson.lectureMarkdown || '（本节暂无图文讲义）');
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
    hydrateMarkdownAndEditor(root, state);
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
    });

    root.addEventListener('change', function (e) {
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
