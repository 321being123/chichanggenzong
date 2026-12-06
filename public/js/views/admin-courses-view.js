// ========== 在线课程后台管理与批改工作台 View（role: view，0 网络，零内联事件/样式，2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §6.1、§7.3。
(function (global) {
  'use strict';

  var teacherEditor = null;
  var teacherEditorKey = '';

  function esc(v) {
    if (typeof global.escapeHtml === 'function') return global.escapeHtml(String(v == null ? '' : v));
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function destroyTeacherEditor() {
    if (teacherEditor) {
      try { teacherEditor.destroy(); } catch (_) {}
      teacherEditor = null;
      teacherEditorKey = '';
    }
  }

  function topTabsHtml(state) {
    var html = '<div class="crs-header-bar">';
    html += '<div><h2 class="crs-header-title">在线课程管理与作业批改</h2></div>';
    html += '<div class="crs-nav-pills">';
    if (state.capabilities.canManageAny) {
      html += '<button type="button" class="crs-pill-btn' + (state.sub === 'manage' ? ' active' : '') + '" data-acrs-act="sub-manage">课程与名单管理</button>';
    }
    if (state.capabilities.canGradeAny) {
      html += '<button type="button" class="crs-pill-btn' + (state.sub === 'grading' ? ' active' : '') + '" data-acrs-act="sub-grading">作业批改工作台'
        + (state.workbenchCounts.submitted > 0 ? (' (' + state.workbenchCounts.submitted + ')') : '') + '</button>';
    }
    html += '</div></div>';
    return html;
  }

  function manageViewHtml(state) {
    var manageCourses = state.courses.filter(function (c) { return c.canManage; });
    var html = '<div class="crs-admin-split">';

    // 左侧课程列表 + 新建按钮
    html += '<div class="crs-card">';
    html += '<div class="crs-actions-row"><strong>我负责的课程</strong>'
      + '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="open-new-course">+ 新建课程</button></div>';
    if (!manageCourses.length) {
      html += '<div class="crs-empty">暂无可管理的课程，点击上方新建。</div>';
    } else {
      manageCourses.forEach(function (c) {
        var active = String(state.selectedCourseId) === String(c.id);
        html += '<button type="button" class="crs-lesson-item' + (active ? ' active' : '') + '" data-acrs-act="select-course" data-course-id="' + esc(c.id) + '">';
        html += '<span>' + esc(c.title) + '</span>';
        html += '<span class="crs-lesson-meta">' + esc(c.status) + ' · ' + esc(c.accessLevel) + ' · ' + esc(c.lessonCount) + ' 节</span>';
        html += '</button>';
      });
    }
    html += '</div>';

    // 右侧课程详情编排
    html += '<div class="crs-card">';
    if (!state.courseDetail) {
      html += '<div class="crs-empty">请从左侧选择一门课程进行排课与权限管理。</div>';
    } else {
      var d = state.courseDetail;
      var c = d.course;
      html += '<h3>课程设置：' + esc(c.title) + '</h3>';
      html += '<div class="crs-form-grid">';
      html += '<div class="crs-field"><label>课程标题</label><input class="crs-input" id="acrs-course-title" value="' + esc(c.title) + '"></div>';
      html += '<div class="crs-field"><label>访问档位</label><select class="crs-select" id="acrs-course-access">'
        + '<option value="public"' + (c.accessLevel === 'public' ? ' selected' : '') + '>公开免费 (public)</option>'
        + '<option value="login"' + (c.accessLevel === 'login' ? ' selected' : '') + '>登录免费 (login)</option>'
        + '<option value="paid_member"' + (c.accessLevel === 'paid_member' ? ' selected' : '') + '>付费社群会员 (paid_member)</option>'
        + '<option value="enrolled_only"' + (c.accessLevel === 'enrolled_only' ? ' selected' : '') + '>指定白名单 (enrolled_only)</option>'
        + '</select></div>';
      html += '<div class="crs-field"><label>发布状态</label><select class="crs-select" id="acrs-course-status">'
        + '<option value="draft"' + (c.status === 'draft' ? ' selected' : '') + '>草稿 (draft)</option>'
        + '<option value="published"' + (c.status === 'published' ? ' selected' : '') + '>已发布 (published)</option>'
        + '<option value="archived"' + (c.status === 'archived' ? ' selected' : '') + '>已归档下架 (archived)</option>'
        + '</select></div>';
      html += '</div>';
      html += '<div class="crs-field"><label>课程简介</label><textarea class="crs-textarea" id="acrs-course-summary" rows="2">' + esc(c.summary) + '</textarea></div>';
      html += '<div class="crs-actions-row">'
        + '<label class="crs-checkbox-label"><input type="checkbox" id="acrs-course-bili-link"' + (c.showBilibiliLink ? ' checked' : '') + '> 展示「去 B 站打开高清原片 ↗」链接</label>'
        + '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="save-course">保存课程设置</button>'
        + '<button type="button" class="crs-pill-btn crs-pill-btn--danger" data-acrs-act="delete-course">删除（零作业可用）</button>'
        + '</div>';

      // 章节与课时
      html += '<hr><h4>章节与课时（含收件与互看独立双开关）</h4>';
      html += '<div class="crs-actions-row">'
        + '<input class="crs-input" id="acrs-new-chapter-title" placeholder="输入新章节名称…">'
        + '<button type="button" class="crs-pill-btn" data-acrs-act="add-chapter">+ 添加章节</button>'
        + '</div>';

      (d.chapters || []).forEach(function (ch) {
        html += '<div class="crs-attempt-card">';
        html += '<div class="crs-actions-row"><strong>章节：' + esc(ch.title) + '</strong>'
          + '<button type="button" class="crs-pill-btn" data-acrs-act="open-new-lesson" data-chapter-id="' + esc(ch.id) + '">+ 新增课时</button>'
          + '<button type="button" class="crs-pill-btn crs-pill-btn--danger" data-acrs-act="delete-chapter" data-chapter-id="' + esc(ch.id) + '">删章节</button>'
          + '</div>';
        (ch.lessons || []).forEach(function (l) {
          var st = l.homeworkStats || { submitted: 0, needsRevision: 0, passed: 0 };
          html += '<div class="crs-peer-card">';
          html += '<div class="crs-actions-row"><strong>' + esc(l.title) + '</strong>'
            + '<span class="crs-badge">' + esc(l.status) + '</span>'
            + (l.isFreePreview ? '<span class="crs-badge crs-badge--public">免费试看</span>' : '')
            + (l.videoBvid ? '<span class="crs-badge">' + esc(l.videoBvid) + ' P' + esc(l.videoPage) + '</span>' : '')
            + '<span class="crs-badge">作业:' + esc(l.assignmentMode) + '</span>'
            + '</div>';
          if (l.assignmentMode !== 'none') {
            html += '<div class="crs-lesson-meta">待批改 ' + st.submitted + ' · 待订正 ' + st.needsRevision + ' · 已通过 ' + st.passed
              + ' | 收件：<strong>' + (l.submissionState === 'open' ? '开放中' : '已截止') + '</strong>'
              + ' | 互看：<strong>' + (l.peerShareState === 'shared' ? '已公开互看' : '私密') + '</strong></div>';
          }
          html += '<div class="crs-actions-row">';
          html += '<button type="button" class="crs-pill-btn" data-acrs-act="edit-lesson" data-lesson-id="' + esc(l.id) + '">编辑课时</button>';
          if (l.assignmentMode !== 'none') {
            if (l.submissionState === 'open') {
              html += '<button type="button" class="crs-pill-btn" data-acrs-act="sub-state" data-lesson-id="' + esc(l.id) + '" data-next="closed">截止收件</button>';
            } else {
              html += '<button type="button" class="crs-pill-btn" data-acrs-act="sub-state" data-lesson-id="' + esc(l.id) + '" data-next="open">重开收件</button>';
            }
            if (l.peerShareState === 'private') {
              html += '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="peer-state" data-lesson-id="' + esc(l.id) + '" data-next="shared">开放完结互看</button>';
            } else {
              html += '<button type="button" class="crs-pill-btn crs-pill-btn--danger" data-acrs-act="peer-state" data-lesson-id="' + esc(l.id) + '" data-next="private">切回私密</button>';
            }
          }
          html += '<button type="button" class="crs-pill-btn crs-pill-btn--danger" data-acrs-act="delete-lesson" data-lesson-id="' + esc(l.id) + '">删课时</button>';
          html += '</div></div>';
        });
        html += '</div>';
      });

      // 课程工作人员
      html += '<hr><h4>课程负责人与助教</h4>';
      html += '<div class="crs-actions-row">'
        + '<input class="crs-input" id="acrs-staff-username" placeholder="工作人员用户名">'
        + '<select class="crs-select" id="acrs-staff-role"><option value="grader">助教（仅批改）</option><option value="manager">课程负责人</option></select>'
        + '<button type="button" class="crs-pill-btn" data-acrs-act="add-staff">+ 添加人员</button></div>';
      (d.staff || []).forEach(function (s) {
        html += '<div class="crs-actions-row"><span>' + esc(s.nickname) + ' (' + esc(s.username) + ') · <strong>' + esc(s.staff_role) + '</strong></span>'
          + '<button type="button" class="crs-pill-btn crs-pill-btn--danger" data-acrs-act="remove-staff" data-staff-id="' + esc(s.id) + '">移除</button></div>';
      });

      // 单课白名单
      html += '<hr><h4>单课特批 / 训练营白名单</h4>';
      html += '<div class="crs-actions-row">'
        + '<input class="crs-input" id="acrs-enroll-username" placeholder="学员用户名">'
        + '<input class="crs-input" id="acrs-enroll-note" placeholder="备注（选填）">'
        + '<button type="button" class="crs-pill-btn" data-acrs-act="add-enroll">+ 加入白名单</button></div>';
      (d.enrollments || []).forEach(function (en) {
        html += '<div class="crs-actions-row"><span>' + esc(en.nickname) + ' (' + esc(en.username) + ') · ' + esc(en.status) + '</span>'
          + '<button type="button" class="crs-pill-btn" data-acrs-act="toggle-enroll" data-enroll-id="' + esc(en.id) + '" data-next="' + (en.status === 'active' ? 'revoked' : 'active') + '">'
          + (en.status === 'active' ? '撤回授权' : '恢复授权') + '</button></div>';
      });
    }
    html += '</div></div>';
    return html;
  }

  function gradingViewHtml(state) {
    var gradableCourses = state.courses.filter(function (c) { return c.canGrade; });
    var html = '<div class="crs-admin-split">';

    // 左侧待批改队列
    html += '<div class="crs-card">';
    html += '<div class="crs-form-grid">';
    html += '<div class="crs-field"><label>筛选课程</label><select class="crs-select" id="acrs-grade-course">';
    html += '<option value="">全部我可批改的课程</option>';
    gradableCourses.forEach(function (c) {
      html += '<option value="' + esc(c.id) + '"' + (String(state.gradingCourseFilter) === String(c.id) ? ' selected' : '') + '>' + esc(c.title) + '</option>';
    });
    html += '</select></div>';
    html += '<div class="crs-field"><label>作业状态</label><select class="crs-select" id="acrs-grade-status">'
      + '<option value="submitted"' + (state.gradingStatusFilter === 'submitted' ? ' selected' : '') + '>待批改 (' + (state.workbenchCounts.submitted || 0) + ')</option>'
      + '<option value="needs_revision"' + (state.gradingStatusFilter === 'needs_revision' ? ' selected' : '') + '>待订正 (' + (state.workbenchCounts.needs_revision || 0) + ')</option>'
      + '<option value="passed"' + (state.gradingStatusFilter === 'passed' ? ' selected' : '') + '>已通过 (' + (state.workbenchCounts.passed || 0) + ')</option>'
      + '<option value="all"' + (state.gradingStatusFilter === 'all' ? ' selected' : '') + '>全部 (' + (state.workbenchCounts.total || 0) + ')</option>'
      + '</select></div>';
    html += '</div>';

    if (!state.workbenchItems.length) {
      html += '<div class="crs-empty">当前筛选下暂无作业。</div>';
    } else {
      state.workbenchItems.forEach(function (it) {
        var active = String(state.selectedHomeworkId) === String(it.id);
        html += '<button type="button" class="crs-lesson-item' + (active ? ' active' : '') + '" data-acrs-act="open-hw" data-hw-id="' + esc(it.id) + '">';
        html += '<span>' + esc(it.studentNickname) + ' · ' + esc(it.lessonTitle) + '</span>';
        html += '<span class="crs-lesson-meta">' + esc(it.courseTitle) + ' · 第 ' + esc(it.activeAttemptNo || it.lastAllocatedAttemptNo) + ' 轮 · ' + esc(it.status) + '</span>';
        html += '</button>';
      });
    }
    html += '</div>';

    // 右侧作业详情与批改编辑器
    html += '<div class="crs-card">';
    var hw = state.homeworkDetail;
    if (!hw) {
      html += '<div class="crs-empty">请从左侧选择一份学生作业进行批改。</div>';
    } else {
      html += '<div class="crs-actions-row"><h3>' + esc(hw.studentNickname) + '（' + esc(hw.studentUsername) + '）· ' + esc(hw.lessonTitle) + '</h3>'
        + '<span class="crs-badge">' + esc(hw.status) + '</span></div>';

      // 管控开关
      html += '<div class="crs-actions-row">';
      html += '<label class="crs-checkbox-label"><input type="checkbox" data-acrs-act="mod-hide-peer"' + (hw.teacherHiddenFromPeers ? ' checked' : '') + '> 老师隐藏该篇不参与同学互看</label>';
      if (hw.canManageCourse) {
        html += '<label class="crs-checkbox-label"><input type="checkbox" data-acrs-act="mod-allow-peer-submit"' + (hw.allowSubmitAfterPeerView ? ' checked' : '') + '> 特批看过公开答案后允许重交</label>';
      }
      html += '</div>';

      // 历史轮次与评语
      (hw.attempts || []).forEach(function (att) {
        html += '<div class="crs-attempt-card">';
        html += '<div class="crs-actions-row"><strong>第 ' + esc(att.attemptNo) + ' 轮</strong>'
          + '<span class="crs-badge">' + esc(att.attemptState) + '</span>'
          + (att.submittedAfterPeerView ? '<span class="crs-badge crs-badge--revision">看过公开答案后特批提交</span>' : '')
          + '</div>';
        html += '<div class="crs-markdown-body" data-acrs-md="att-' + esc(att.attemptNo) + '"></div>';
        (att.reviews || []).forEach(function (rev) {
          html += '<div class="crs-review-box"><div class="crs-actions-row"><strong>评语 v' + esc(rev.versionNo) + ' (' + esc(rev.revisionKind) + ')</strong>'
            + '<span class="crs-badge">' + esc(rev.reviewResult) + '</span><span>' + esc(rev.reviewerName) + '</span></div>'
            + '<div class="crs-markdown-body" data-acrs-md="rev-' + esc(att.attemptNo) + '-' + esc(rev.versionNo) + '"></div></div>';
        });
        if (att.attemptState === 'reviewed' && att.latestReviewVersion >= 1) {
          html += '<div class="crs-actions-row"><button type="button" class="crs-pill-btn" data-acrs-act="open-errata" data-attempt-no="'
            + esc(att.attemptNo) + '" data-latest-ver="' + esc(att.latestReviewVersion) + '" data-latest-res="' + esc(att.latestReviewResult) + '">追加评语补充/勘误</button></div>';
        }
        html += '</div>';
      });

      // 待批改操作区
      if (hw.status === 'submitted' && hw.activeAttemptNo) {
        html += '<div class="crs-attempt-card">';
        html += '<h4>批改第 ' + esc(hw.activeAttemptNo) + ' 轮作业</h4>';
        html += '<div class="crs-field"><label>三档结论</label><select class="crs-select" id="acrs-review-result">'
          + '<option value="excellent"' + (state.teacherDraftResult === 'excellent' ? ' selected' : '') + '>🌟 优秀通过 (excellent)</option>'
          + '<option value="pass"' + (state.teacherDraftResult === 'pass' ? ' selected' : '') + '>✓ 合格通过 (pass)</option>'
          + '<option value="needs_revision"' + (state.teacherDraftResult === 'needs_revision' ? ' selected' : '') + '>↩ 打回订正重交 (needs_revision)</option>'
          + '</select></div>';
        html += '<div class="crs-editor-host" id="acrs-teacher-editor-host"></div>';
        html += '<div class="crs-actions-row">';
        html += '<button type="button" class="crs-pill-btn" data-acrs-act="save-teacher-draft"' + (state.saving ? ' disabled' : '') + '>保存批改草稿</button>';
        html += '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="publish-grade"' + (state.saving ? ' disabled' : '') + '>发布批改</button>';
        if (state.nextPendingHomeworkId) {
          html += '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="publish-grade-next"' + (state.saving ? ' disabled' : '') + '>发布并批改下一份 →</button>';
        }
        html += '</div></div>';
      }
    }
    html += '</div></div>';
    return html;
  }

  // 统一适配 public/js/admin.js:74 的 openAdminModal(title, bodyHtml, actionsHtml, options) 字符串合同（零内联 onclick）
  function openCourseAdminModal(title, bodyHtml, confirmLabel, onConfirm, options) {
    if (typeof global.openAdminModal !== 'function') return;
    var actionsHtml = '<button type="button" class="btn btn-outline" data-act="closeAdminModal">取消</button>'
      + '<button type="button" class="btn btn-primary" id="acrs-modal-confirm">' + esc(confirmLabel || '确定') + '</button>';
    global.openAdminModal(title, bodyHtml, actionsHtml, options);
    var confirmBtn = document.getElementById('acrs-modal-confirm');
    if (confirmBtn && typeof onConfirm === 'function') {
      confirmBtn.addEventListener('click', function () { onConfirm(); });
    }
  }

  function openCourseCreateModal() {
    var bodyHtml = '<div class="crs-form-grid">'
      + '<div class="crs-field"><label>课程标题</label><input class="crs-input" id="m-crs-title" placeholder="例如：可转债投资实操课"></div>'
      + '<div class="crs-field"><label>访问档位</label><select class="crs-select" id="m-crs-access">'
      + '<option value="paid_member">付费社群会员 (paid_member)</option>'
      + '<option value="public">公开免费 (public)</option>'
      + '<option value="login">登录免费 (login)</option>'
      + '<option value="enrolled_only">指定白名单 (enrolled_only)</option></select></div>'
      + '<div class="crs-field"><label>课程简介</label><textarea class="crs-textarea" id="m-crs-summary" rows="3"></textarea></div>'
      + '</div>';
    openCourseAdminModal('新建在线课程', bodyHtml, '创建', function () {
      var title = (document.getElementById('m-crs-title') || {}).value || '';
      title = title.trim();
      if (!title) {
        if (typeof global.showToast === 'function') global.showToast('请输入课程标题');
        return;
      }
      var accessLevel = (document.getElementById('m-crs-access') || {}).value || 'paid_member';
      var summary = ((document.getElementById('m-crs-summary') || {}).value || '').trim();
      if (typeof global.closeAdminModal === 'function') global.closeAdminModal();
      global.AdminCoursesPresenter.createCourse({ title: title, accessLevel: accessLevel, summary: summary, status: 'draft' });
    });
  }

  function openLessonModal(courseId, chapterId, lesson) {
    var isEdit = !!lesson;
    var bodyHtml = '<div class="crs-form-grid">'
      + '<div class="crs-field"><label>课时标题</label><input class="crs-input" id="m-ls-title" value="' + esc(isEdit ? lesson.title : '') + '"></div>'
      + '<div class="crs-field"><label>状态</label><select class="crs-select" id="m-ls-status">'
      + '<option value="draft"' + (!isEdit || lesson.status === 'draft' ? ' selected' : '') + '>草稿</option>'
      + '<option value="published"' + (isEdit && lesson.status === 'published' ? ' selected' : '') + '>已发布</option>'
      + '<option value="archived"' + (isEdit && lesson.status === 'archived' ? ' selected' : '') + '>已归档</option></select></div>'
      + '<div class="crs-field"><label>B站视频（支持纯 BV 号 / 链接 / iframe）</label><input class="crs-input" id="m-ls-video" value="' + esc(isEdit && lesson.videoBvid ? lesson.videoBvid : '') + '" placeholder="例如 BV1GJ411x7h7 或 B站链接"></div>'
      + '<div class="crs-field"><label>分 P / 起播秒 / 时长标签</label><div class="crs-actions-row">'
      + '<input class="crs-input" id="m-ls-page" type="number" min="1" value="' + esc(isEdit ? (lesson.videoPage || 1) : 1) + '">'
      + '<input class="crs-input" id="m-ls-start" type="number" min="0" value="' + esc(isEdit ? (lesson.videoStartSec || 0) : 0) + '">'
      + '<input class="crs-input" id="m-ls-dur" value="' + esc(isEdit ? (lesson.videoDurationLabel || '') : '') + '" placeholder="如 18:30"></div></div>'
      + '<div class="crs-field"><label>作业模式</label><select class="crs-select" id="m-ls-amode">'
      + '<option value="none"' + (!isEdit || lesson.assignmentMode === 'none' ? ' selected' : '') + '>无作业</option>'
      + '<option value="optional"' + (isEdit && lesson.assignmentMode === 'optional' ? ' selected' : '') + '>选做作业</option>'
      + '<option value="required"' + (isEdit && lesson.assignmentMode === 'required' ? ' selected' : '') + '>必做作业（通过后完课）</option></select></div>'
      + '<div class="crs-field"><label class="crs-checkbox-label"><input type="checkbox" id="m-ls-preview"' + (isEdit && lesson.isFreePreview ? ' checked' : '') + '> 允许免费试看视频与讲义</label></div>'
      + '<div class="crs-field"><label>配套图文讲义（Markdown）</label><textarea class="crs-textarea" id="m-ls-lecture" rows="5">' + esc(isEdit ? (lesson.lectureMarkdown || '') : '') + '</textarea></div>'
      + '<div class="crs-field"><label>课后作业题目与模板（Markdown）</label><textarea class="crs-textarea" id="m-ls-prompt" rows="4">' + esc(isEdit ? (lesson.assignmentPromptMd || '') : '') + '</textarea></div>'
      + '</div>';

    openCourseAdminModal(isEdit ? '编辑课时' : '新增课时', bodyHtml, '保存课时', function () {
      var title = ((document.getElementById('m-ls-title') || {}).value || '').trim();
      if (!title) {
        if (typeof global.showToast === 'function') global.showToast('请输入课时标题');
        return;
      }
      var payload = {
        chapterId: isEdit ? lesson.chapterId : chapterId,
        title: title,
        status: document.getElementById('m-ls-status').value,
        isFreePreview: document.getElementById('m-ls-preview').checked,
        videoInput: document.getElementById('m-ls-video').value.trim(),
        videoPage: Number(document.getElementById('m-ls-page').value) || 1,
        videoStartSec: Number(document.getElementById('m-ls-start').value) || 0,
        videoDurationLabel: document.getElementById('m-ls-dur').value.trim(),
        assignmentMode: document.getElementById('m-ls-amode').value,
        lectureMarkdown: document.getElementById('m-ls-lecture').value,
        assignmentPromptMd: document.getElementById('m-ls-prompt').value,
      };
      if (typeof global.closeAdminModal === 'function') global.closeAdminModal();
      global.AdminCoursesPresenter.saveLesson(courseId, isEdit ? lesson.id : null, payload);
    }, { wide: true });
  }

  function openErrataModal(attemptNo, latestVer, latestRes) {
    var bodyHtml = '<div class="crs-form-grid">'
      + '<div class="crs-field"><label>补充/勘误评语（将追加为第 ' + (Number(latestVer) + 1) + ' 版，保留原版历史）</label>'
      + '<textarea class="crs-textarea" id="m-errata-md" rows="5" placeholder="输入补充或勘误评语…"></textarea></div>'
      + '</div>';
    openCourseAdminModal('追加评语勘误（第 ' + attemptNo + ' 轮）', bodyHtml, '发布勘误版本', function () {
      var md = ((document.getElementById('m-errata-md') || {}).value || '').trim();
      if (!md) {
        if (typeof global.showToast === 'function') global.showToast('请输入补充或勘误评语');
        return;
      }
      if (typeof global.closeAdminModal === 'function') global.closeAdminModal();
      global.AdminCoursesPresenter.appendErrata(Number(attemptNo), Number(latestVer), latestRes, md);
    });
  }

  function hydrateGrading(root, state) {
    if (state.sub !== 'grading' || !state.homeworkDetail) {
      destroyTeacherEditor();
      return;
    }
    var hw = state.homeworkDetail;
    if (global.CourseEditor) {
      (hw.attempts || []).forEach(function (att) {
        var aEl = root.querySelector('[data-acrs-md="att-' + att.attemptNo + '"]');
        if (aEl) global.CourseEditor.renderMarkdown(aEl, att.contentMarkdown);
        (att.reviews || []).forEach(function (rev) {
          var rEl = root.querySelector('[data-acrs-md="rev-' + att.attemptNo + '-' + rev.versionNo + '"]');
          if (rEl) global.CourseEditor.renderMarkdown(rEl, rev.reviewMarkdown);
        });
      });
    }

    var host = root.querySelector('#acrs-teacher-editor-host');
    if (host && global.CourseEditor) {
      var key = hw.id + ':' + hw.activeAttemptNo + ':' + hw.teacherDraftRevision;
      destroyTeacherEditor();
      teacherEditorKey = key;
      global.CourseEditor.mount(host, {
        initialMarkdown: state.teacherDraftMd,
        placeholder: '输入图文批改评语，支持粘贴批注截图…',
        onChange: function (val) { state.teacherDraftMd = val; },
      }).then(function (inst) {
        if (teacherEditorKey === key) teacherEditor = inst;
        else inst.destroy();
      }).catch(function () {});
    } else {
      destroyTeacherEditor();
    }
  }

  function render() {
    var root = document.getElementById('view-courses');
    if (!root || !global.AdminCoursesPresenter) return;
    bindEvents(root);
    var state = global.AdminCoursesPresenter.state;
    var html = '<div class="crs-shell">' + topTabsHtml(state);
    if (state.error) {
      html += '<div class="crs-card"><div class="crs-empty">' + esc(state.error) + '</div></div>';
    } else if (state.sub === 'grading') {
      html += gradingViewHtml(state);
    } else {
      html += manageViewHtml(state);
    }
    html += '</div>';
    root.innerHTML = html;
    hydrateGrading(root, state);
  }

  function findLessonInDetail(detail, lessonId) {
    if (!detail || !detail.chapters) return null;
    for (var i = 0; i < detail.chapters.length; i++) {
      var ls = detail.chapters[i].lessons || [];
      for (var j = 0; j < ls.length; j++) {
        if (String(ls[j].id) === String(lessonId)) return ls[j];
      }
    }
    return null;
  }

  function bindEvents(root) {
    if (root.__acrsBound) return;
    root.__acrsBound = true;
    root.addEventListener('click', async function (e) {
      var btn = e.target.closest('[data-acrs-act]');
      if (!btn || !root.contains(btn)) return;
      var act = btn.getAttribute('data-acrs-act');
      var P = global.AdminCoursesPresenter;
      var state = P.state;

      if (act === 'sub-manage') { P.switchSub('manage'); return; }
      if (act === 'sub-grading') { P.switchSub('grading'); return; }
      if (act === 'open-new-course') { openCourseCreateModal(); return; }
      if (act === 'select-course') { P.selectCourse(btn.getAttribute('data-course-id')); return; }
      if (act === 'save-course' && state.selectedCourseId) {
        P.updateCourse(state.selectedCourseId, {
          title: root.querySelector('#acrs-course-title').value.trim(),
          accessLevel: root.querySelector('#acrs-course-access').value,
          status: root.querySelector('#acrs-course-status').value,
          summary: root.querySelector('#acrs-course-summary').value.trim(),
          showBilibiliLink: root.querySelector('#acrs-course-bili-link').checked,
        });
        return;
      }
      if (act === 'delete-course' && state.selectedCourseId) { P.deleteCourse(state.selectedCourseId); return; }
      if (act === 'add-chapter' && state.selectedCourseId) {
        var inp = root.querySelector('#acrs-new-chapter-title');
        if (inp && inp.value.trim()) P.createChapter(state.selectedCourseId, inp.value.trim());
        return;
      }
      if (act === 'delete-chapter' && state.selectedCourseId) {
        P.deleteChapter(state.selectedCourseId, btn.getAttribute('data-chapter-id'));
        return;
      }
      if (act === 'open-new-lesson' && state.selectedCourseId) {
        openLessonModal(state.selectedCourseId, btn.getAttribute('data-chapter-id'), null);
        return;
      }
      if (act === 'edit-lesson' && state.selectedCourseId) {
        var l = findLessonInDetail(state.courseDetail, btn.getAttribute('data-lesson-id'));
        if (l) openLessonModal(state.selectedCourseId, l.chapterId, l);
        return;
      }
      if (act === 'delete-lesson' && state.selectedCourseId) {
        P.deleteLesson(state.selectedCourseId, btn.getAttribute('data-lesson-id'));
        return;
      }
      if (act === 'sub-state' && state.selectedCourseId) {
        P.setSubmissionState(state.selectedCourseId, btn.getAttribute('data-lesson-id'), btn.getAttribute('data-next'), false);
        return;
      }
      if (act === 'peer-state' && state.selectedCourseId) {
        var lid = btn.getAttribute('data-lesson-id');
        var next = btn.getAttribute('data-next');
        var res = await P.setPeerShareState(state.selectedCourseId, lid, next);
        if (res && res.needsOverrideConfirm) {
          var overrideHtml = '<div class="crs-form-grid"><p>' + esc(res.message) + '</p>'
            + '<input class="crs-input" id="m-override-reason" placeholder="填写例外开放说明原因（必填，记入审计）"></div>';
          openCourseAdminModal('确认例外开放同学互看', overrideHtml, '确认强制开放', function () {
            var reason = ((document.getElementById('m-override-reason') || {}).value || '').trim();
            if (!reason) {
              if (typeof global.showToast === 'function') global.showToast('请填写例外开放说明原因');
              return;
            }
            if (typeof global.closeAdminModal === 'function') global.closeAdminModal();
            P.setPeerShareState(state.selectedCourseId, lid, 'shared', {
              forceOverrideUnfinishedRevision: true,
              overrideReason: reason,
            });
          });
        }
        return;
      }
      if (act === 'add-staff' && state.selectedCourseId) {
        var u = root.querySelector('#acrs-staff-username').value.trim();
        var r = root.querySelector('#acrs-staff-role').value;
        if (u) P.addStaff(state.selectedCourseId, u, r);
        return;
      }
      if (act === 'remove-staff' && state.selectedCourseId) {
        P.removeStaff(state.selectedCourseId, btn.getAttribute('data-staff-id'));
        return;
      }
      if (act === 'add-enroll' && state.selectedCourseId) {
        var eu = root.querySelector('#acrs-enroll-username').value.trim();
        var en = root.querySelector('#acrs-enroll-note').value.trim();
        if (eu) P.addEnrollment(state.selectedCourseId, eu, null, en);
        return;
      }
      if (act === 'toggle-enroll' && state.selectedCourseId) {
        P.updateEnrollmentStatus(state.selectedCourseId, btn.getAttribute('data-enroll-id'), btn.getAttribute('data-next'));
        return;
      }
      if (act === 'open-hw') { P.openHomework(btn.getAttribute('data-hw-id')); return; }
      if (act === 'save-teacher-draft') {
        var resSel = root.querySelector('#acrs-review-result');
        P.saveTeacherDraft(teacherEditor ? teacherEditor.getValue() : state.teacherDraftMd, resSel ? resSel.value : state.teacherDraftResult);
        return;
      }
      if (act === 'publish-grade' || act === 'publish-grade-next') {
        var resSel2 = root.querySelector('#acrs-review-result');
        P.publishGrade(
          teacherEditor ? teacherEditor.getValue() : state.teacherDraftMd,
          resSel2 ? resSel2.value : state.teacherDraftResult,
          act === 'publish-grade-next'
        );
        return;
      }
      if (act === 'open-errata') {
        openErrataModal(
          btn.getAttribute('data-attempt-no'),
          btn.getAttribute('data-latest-ver'),
          btn.getAttribute('data-latest-res')
        );
        return;
      }
    });

    root.addEventListener('change', function (e) {
      var P = global.AdminCoursesPresenter;
      var target = e.target;
      if (target && target.id === 'acrs-grade-course') {
        P.state.gradingCourseFilter = target.value;
        P.loadWorkbench();
        return;
      }
      if (target && target.id === 'acrs-grade-status') {
        P.state.gradingStatusFilter = target.value;
        P.loadWorkbench();
        return;
      }
      if (target && target.id === 'acrs-review-result') {
        P.state.teacherDraftResult = target.value;
        return;
      }
      var act = target && target.getAttribute && target.getAttribute('data-acrs-act');
      if (act === 'mod-hide-peer') {
        P.moderateHomework({ teacherHiddenFromPeers: !!target.checked });
      } else if (act === 'mod-allow-peer-submit') {
        P.moderateHomework({ allowSubmitAfterPeerView: !!target.checked });
      }
    });
  }

  global.adminCoursesViewRender = render;
  global.renderAdminCourses = function () {
    if (global.AdminCoursesPresenter) global.AdminCoursesPresenter.initFromUrl();
  };
})(window);
