// ========== 在线课程后台管理与批改工作台 View（role: view，0 网络，零内联事件/样式，2026-12-07） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §6.1、§7.3。
(function (global) {
  'use strict';

  var teacherEditor = null;
  var teacherEditorKey = '';
  var lectureEditor = null;
  var promptEditor = null;
  var lessonEditorMountKey = '';

  var STATUS_LABELS = {
    draft: '草稿',
    published: '已发布',
    archived: '已归档',
  };

  var ACCESS_LABELS = {
    public: '公开免费',
    login: '登录免费',
    paid_member: '付费社群会员',
    enrolled_only: '指定白名单',
  };

  var ASSIGNMENT_LABELS = {
    none: '无作业',
    optional: '选做作业',
    required: '必做作业',
  };

  var STAFF_ROLE_LABELS = {
    manager: '课程负责人',
    grader: '助教',
  };

  var ENROLL_STATUS_LABELS = {
    active: '生效中',
    revoked: '已撤回',
  };

  var HW_STATUS_LABELS = {
    draft: '草稿',
    submitted: '待批改',
    needs_revision: '待订正',
    passed: '已通过',
  };

  var ATTEMPT_STATE_LABELS = {
    submitted: '待批改',
    withdrawn: '已撤回',
    reviewed: '已批改',
  };

  var REVIEW_RESULT_LABELS = {
    excellent: '优秀通过',
    pass: '合格通过',
    needs_revision: '打回订正',
  };

  var REVISION_KIND_LABELS = {
    initial: '首次批改',
    errata: '补充/勘误',
  };

  var pickerStates = {
    staff: { selected: null, items: [], open: false, activeIdx: -1, loading: false, seq: 0, timer: null, query: '' },
    enroll: { selected: null, items: [], open: false, activeIdx: -1, loading: false, seq: 0, timer: null, query: '' },
  };
  var videoMetaTimer = null;
  var videoMetaSeq = 0;
  var docOutsideBound = false;

  function esc(v) {
    if (typeof global.escapeHtml === 'function') return global.escapeHtml(String(v == null ? '' : v));
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function toast(msg) {
    if (typeof global.showToast === 'function') global.showToast(msg);
  }

  function labelOf(map, key) {
    return map[key] || String(key || '');
  }

  function resetPicker(kind) {
    var st = pickerStates[kind];
    if (!st) return;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    st.selected = null;
    st.open = false;
    st.activeIdx = -1;
    st.loading = false;
    st.query = '';
  }

  function destroyTeacherEditor() {
    if (teacherEditor) {
      try { teacherEditor.destroy(); } catch (_) {}
      teacherEditor = null;
      teacherEditorKey = '';
    }
  }

  function destroyLessonEditors() {
    if (lectureEditor) {
      try { lectureEditor.destroy(); } catch (_) {}
      lectureEditor = null;
    }
    if (promptEditor) {
      try { promptEditor.destroy(); } catch (_) {}
      promptEditor = null;
    }
    lessonEditorMountKey = '';
  }

  function topTabsHtml(state) {
    var inAdminShell = typeof document !== 'undefined' && !!document.getElementById('admin-shell');
    if (inAdminShell) {
      var adminHtml = '<div class="crs-admin-tabbar"><div class="admin-segmented crs-admin-segmented">';
      if (state.capabilities.canManageAny) {
        adminHtml += '<button type="button" class="admin-seg-btn crs-pill-btn' + (state.sub === 'manage' ? ' active' : '') + '" data-acrs-act="sub-manage">课程与名单管理</button>';
      }
      if (state.capabilities.canGradeAny) {
        adminHtml += '<button type="button" class="admin-seg-btn crs-pill-btn' + (state.sub === 'grading' ? ' active' : '') + '" data-acrs-act="sub-grading">作业批改工作台'
          + (state.workbenchCounts.submitted > 0 ? ('<span class="admin-seg-count">' + state.workbenchCounts.submitted + '</span>') : '') + '</button>';
      }
      adminHtml += '</div></div>';
      return adminHtml;
    }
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

  function userPickerHtml(kind, placeholder) {
    var st = pickerStates[kind];
    var displayVal = st.selected ? (st.selected.nickname + ' (' + st.selected.username + ')') : (st.query || '');
    var html = '<div class="crs-user-picker" data-picker-kind="' + esc(kind) + '">';
    html += '<div class="crs-user-picker-input-wrap">';
    html += '<input type="text" class="crs-input crs-user-picker-input" id="acrs-' + esc(kind) + '-search"'
      + ' data-picker-input="' + esc(kind) + '"'
      + ' value="' + esc(displayVal) + '"'
      + ' placeholder="' + esc(placeholder) + '"'
      + ' autocomplete="off" role="combobox" aria-autocomplete="list" aria-expanded="false"'
      + ' aria-controls="acrs-' + esc(kind) + '-dropdown">';
    if (st.selected) {
      html += '<button type="button" class="crs-user-picker-clear" data-acrs-act="clear-picker" data-picker-kind="' + esc(kind) + '" aria-label="清除已选人员" title="清除已选人员">&times;</button>';
    }
    html += '</div>';
    html += '<div class="crs-user-dropdown" id="acrs-' + esc(kind) + '-dropdown" data-picker-dropdown="' + esc(kind) + '" role="listbox" hidden></div>';
    html += '</div>';
    return html;
  }

  function existingUserSet(state, kind) {
    var set = {};
    var d = state && state.courseDetail;
    if (!d) return set;
    var list = kind === 'staff' ? (d.staff || []) : (d.enrollments || []);
    list.forEach(function (it) {
      if (it && it.username) set[String(it.username)] = true;
    });
    return set;
  }

  function renderPickerDropdown(root, kind) {
    var st = pickerStates[kind];
    var dropdown = root && root.querySelector('[data-picker-dropdown="' + kind + '"]');
    var input = root && root.querySelector('[data-picker-input="' + kind + '"]');
    if (!dropdown || !input) return;

    input.setAttribute('aria-expanded', st.open ? 'true' : 'false');
    if (!st.open) {
      dropdown.hidden = true;
      dropdown.innerHTML = '';
      return;
    }

    dropdown.hidden = false;
    if (st.loading) {
      dropdown.innerHTML = '<div class="crs-user-dropdown-empty">正在搜索站内人员…</div>';
      return;
    }
    if (!st.items.length) {
      dropdown.innerHTML = '<div class="crs-user-dropdown-empty">未找到匹配的站内启用账号，请更换关键词</div>';
      return;
    }

    var state = global.AdminCoursesPresenter ? global.AdminCoursesPresenter.state : null;
    var existed = existingUserSet(state, kind);
    var html = '';
    st.items.forEach(function (item, idx) {
      var isSelected = st.selected && st.selected.username === item.username;
      var isActive = idx === st.activeIdx;
      var inList = !!existed[item.username];
      html += '<button type="button" class="crs-user-option'
        + (isSelected ? ' is-selected' : '')
        + (isActive ? ' is-active' : '') + '"'
        + ' role="option" aria-selected="' + (isSelected ? 'true' : 'false') + '"'
        + ' data-acrs-act="pick-user" data-picker-kind="' + esc(kind) + '"'
        + ' data-username="' + esc(item.username) + '" data-nickname="' + esc(item.nickname) + '">';
      html += '<span class="crs-user-option-main">'
        + '<span class="crs-user-option-nick">' + esc(item.nickname) + '</span>'
        + '<span class="crs-user-option-uname">@' + esc(item.username) + '</span>'
        + '</span>';
      if (inList) {
        html += '<span class="crs-badge">已在名单</span>';
      }
      html += '</button>';
    });
    dropdown.innerHTML = html;
  }

  function syncPickerClearButton(root, kind) {
    var st = pickerStates[kind];
    var wrap = root && root.querySelector('.crs-user-picker[data-picker-kind="' + kind + '"] .crs-user-picker-input-wrap');
    if (!wrap) return;
    var existingBtn = wrap.querySelector('.crs-user-picker-clear');
    if (st.selected && !existingBtn) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crs-user-picker-clear';
      btn.setAttribute('data-acrs-act', 'clear-picker');
      btn.setAttribute('data-picker-kind', kind);
      btn.setAttribute('aria-label', '清除已选人员');
      btn.setAttribute('title', '清除已选人员');
      btn.innerHTML = '&times;';
      wrap.appendChild(btn);
    } else if (!st.selected && existingBtn) {
      existingBtn.remove();
    }
  }

  async function loadPickerUsers(root, kind, query) {
    var st = pickerStates[kind];
    var P = global.AdminCoursesPresenter;
    if (!st || !P || typeof P.searchUsers !== 'function') return;
    var seq = ++st.seq;
    st.open = true;
    st.loading = true;
    st.activeIdx = -1;
    renderPickerDropdown(root, kind);
    try {
      var items = await P.searchUsers(query);
      if (st.seq !== seq) return;
      st.items = Array.isArray(items) ? items : [];
      st.loading = false;
      renderPickerDropdown(root, kind);
    } catch (err) {
      if (st.seq !== seq) return;
      st.items = [];
      st.loading = false;
      renderPickerDropdown(root, kind);
      toast((err && err.message) || '搜索站内人员失败');
    }
  }

  function selectPickerUser(root, kind, user) {
    var st = pickerStates[kind];
    if (!st || !user || !user.username) return;
    st.selected = { username: String(user.username), nickname: String(user.nickname || user.username) };
    st.query = st.selected.nickname + ' (' + st.selected.username + ')';
    st.open = false;
    st.activeIdx = -1;
    var input = root && root.querySelector('[data-picker-input="' + kind + '"]');
    if (input) input.value = st.query;
    syncPickerClearButton(root, kind);
    renderPickerDropdown(root, kind);
  }

  function closeAllPickers(root) {
    ['staff', 'enroll'].forEach(function (k) {
      if (pickerStates[k].open) {
        pickerStates[k].open = false;
        pickerStates[k].activeIdx = -1;
        renderPickerDropdown(root, k);
      }
    });
  }

  function resolvePickedUsername(root, kind) {
    var st = pickerStates[kind];
    if (st && st.selected && st.selected.username) {
      return st.selected.username;
    }
    var input = root && root.querySelector('[data-picker-input="' + kind + '"]');
    var raw = input ? String(input.value || '').trim() : '';
    if (raw && st && Array.isArray(st.items) && st.items.length) {
      var exact = st.items.find(function (item) {
        return item.username === raw || (item.nickname + ' (' + item.username + ')') === raw;
      });
      if (exact) return exact.username;
    }
    return '';
  }

  function statusBadgeClass(status) {
    if (status === 'published') return ' crs-badge--pass';
    if (status === 'archived') return ' crs-badge--archived';
    return ' crs-badge--draft';
  }

  function lessonEditorViewHtml(state) {
    var ed = state.lessonEditor;
    var isEdit = !!ed.lessonId;
    var courseTitle = (state.courseDetail && state.courseDetail.course && state.courseDetail.course.title) || '';
    var html = '<div class="crs-card crs-lesson-editor-page">';

    // 顶栏三级节点归属面包屑与主操作（修复 #227）
    html += '<div class="crs-editor-topbar">';
    html += '<div class="crs-editor-topbar-left">';
    html += '<button type="button" class="crs-pill-btn" data-acrs-act="close-lesson-editor">&larr; 返回课程编排</button>';
    html += '<div class="crs-editor-heading-group">';
    html += '<div class="crs-editor-breadcrumb">'
      + '<span class="crs-node-tag crs-node-tag--course">课程</span><span>' + esc(courseTitle) + '</span>';
    if (ed.chapterTitle) {
      html += '<span class="crs-breadcrumb-sep">/</span>'
        + '<span class="crs-node-tag crs-node-tag--chapter">章节</span><span>' + esc(ed.chapterTitle) + '</span>';
    }
    html += '<span class="crs-breadcrumb-sep">/</span>'
      + '<span class="crs-node-tag crs-node-tag--lesson">课时</span>'
      + '<span>' + (isEdit ? ('编辑：' + esc(ed.title || '未命名课时')) : '新增课时') + '</span>'
      + '</div>';
    html += '<h3 class="crs-section-title">' + (isEdit ? '编辑课时内容' : '新增课时内容') + '</h3>';
    html += '</div></div>';
    html += '<div class="crs-editor-topbar-actions">';
    html += '<button type="button" class="crs-pill-btn" data-acrs-act="close-lesson-editor"' + (state.saving ? ' disabled' : '') + '>取消</button>';
    html += '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="save-lesson-page"' + (state.saving ? ' disabled' : '') + '>'
      + (state.saving ? '正在保存…' : '保存课时') + '</button>';
    html += '</div></div>';

    // 区块 1：基础信息
    html += '<div class="crs-editor-section">';
    html += '<h4 class="crs-section-heading">基本信息</h4>';
    html += '<div class="crs-form-grid crs-form-grid--3">';
    html += '<div class="crs-field"><label for="acrs-ls-title">课时标题</label>'
      + '<input class="crs-input" id="acrs-ls-title" value="' + esc(ed.title) + '" placeholder="例如：第 1 节 认识自由现金流"></div>';
    html += '<div class="crs-field"><label for="acrs-ls-status">发布状态</label><select class="crs-select" id="acrs-ls-status">'
      + '<option value="draft"' + (ed.status === 'draft' ? ' selected' : '') + '>草稿（仅后台可见）</option>'
      + '<option value="published"' + (ed.status === 'published' ? ' selected' : '') + '>已发布（学员可见）</option>'
      + '<option value="archived"' + (ed.status === 'archived' ? ' selected' : '') + '>已归档（下架保留历史）</option>'
      + '</select></div>';
    html += '<div class="crs-field"><label for="acrs-ls-amode">课后作业要求</label><select class="crs-select" id="acrs-ls-amode">'
      + '<option value="none"' + (ed.assignmentMode === 'none' ? ' selected' : '') + '>无作业</option>'
      + '<option value="optional"' + (ed.assignmentMode === 'optional' ? ' selected' : '') + '>选做作业</option>'
      + '<option value="required"' + (ed.assignmentMode === 'required' ? ' selected' : '') + '>必做作业（批改通过后完课）</option>'
      + '</select></div>';
    html += '</div>';
    html += '<div class="crs-actions-row crs-actions-row--compact">'
      + '<label class="crs-checkbox-label"><input type="checkbox" id="acrs-ls-preview"' + (ed.isFreePreview ? ' checked' : '') + '> 允许未解锁学员免费试看本节视频与讲义</label>'
      + '</div>';
    html += '</div>';

    // 区块 2：B 站视频配置（拆清 3 项通俗中文标签与填写说明，修复 #223）
    html += '<div class="crs-divider"></div>';
    html += '<div class="crs-editor-section">';
    html += '<h4 class="crs-section-heading">B 站视频设置（选填）</h4>';
    html += '<div class="crs-field"><label for="acrs-ls-video">B 站视频地址或 BV 号</label>'
      + '<input class="crs-input" id="acrs-ls-video" value="' + esc(ed.videoInput) + '" placeholder="直接粘贴 B 站视频网址、BV 号或嵌入代码，例如 BV1GJ411x7h7">'
      + '<span class="crs-field-hint">支持粘贴 B 站网页链接、纯 BV 号或官方嵌入代码，系统会自动提取视频编号。无视频可留空。</span></div>';
    html += '<div class="crs-form-grid crs-form-grid--3 crs-mt-sm">';
    html += '<div class="crs-field"><label for="acrs-ls-page">视频分集序号（多 P 视频用）</label>'
      + '<input class="crs-input" id="acrs-ls-page" type="number" min="1" value="' + esc(ed.videoPage) + '">'
      + '<span class="crs-field-hint">普通单集视频填 1；如果该 B 站稿件包含多集，填写要播放的第几集。</span></div>';
    html += '<div class="crs-field"><label for="acrs-ls-start">开始播放位置（秒，选填）</label>'
      + '<input class="crs-input" id="acrs-ls-start" type="number" min="0" value="' + esc(ed.videoStartSec) + '">'
      + '<span class="crs-field-hint">从视频第几秒开始播，默认 0 表示从头播放（例如填 90 表示从 1 分 30 秒开始）。</span></div>';
    html += '<div class="crs-field"><label for="acrs-ls-dur">目录显示时长（选填）</label>'
      + '<div class="crs-inline-input-action">'
      + '<input class="crs-input crs-input--grow" id="acrs-ls-dur" value="' + esc(ed.videoDurationLabel) + '" placeholder="粘贴 B 站链接后自动获取，留空保存也会自动读取">'
      + '<button type="button" class="crs-pill-btn" data-acrs-act="resolve-video-meta"' + (state.saving ? ' disabled' : '') + '>自动获取</button>'
      + '</div>'
      + '<span class="crs-field-hint' + (ed.videoMetaStatus === 'ok' ? ' crs-field-hint--ok' : (ed.videoMetaStatus === 'warn' ? ' crs-field-hint--warn' : '')) + '" id="acrs-ls-dur-hint">'
      + esc(ed.videoMetaMessage || '粘贴 B 站视频链接后自动读取时长；留空保存也会自动读取，失败时可手动填写（如 18:30）。')
      + '</span></div>';
    html += '</div>';
    html += '</div>';

    // 区块 2.5：音频 + 2K 无损 PPT 课程包（本机零带宽卡顿模式，仅已保存课时可上传）
    html += '<div class="crs-divider"></div>';
    html += '<div class="crs-editor-section">';
    html += '<h4 class="crs-section-heading">音频 + 2K 无损 PPT 同步课包（本机模式，选填）</h4>';
    if (!ed.lessonId) {
      html += '<p class="crs-field-hint crs-section-hint">请先点击「保存课时」创建课时，随后即可直接上传本地生成的标准课程包（.zip），启用 10s 分片语音、2K 无损 PPT、同步逐字稿与课中弹点作业。</p>';
    } else {
      html += '<div class="crs-notice-banner' + (ed.hasMediaPack ? ' crs-notice-banner--ok' : '') + '">';
      if (ed.hasMediaPack) {
        html += '当前课时已启用「音频 + 2K 无损 PPT」模式'
          + (ed.mediaUpdatedAt ? ('（更新于 ' + esc(fmtTime(ed.mediaUpdatedAt)) + '）') : '')
          + '。可重新上传 .zip 课程包覆盖更新，或前往前台「校准时间轴」页签微调翻页与作业弹点。';
      } else {
        html += '当前尚未上传课程包（仍为 B 站录播或纯图文模式）。上传由本地脚本打包的 .zip 课程包（上限 60MB）后将自动切换为「音频 + 2K PPT」同步课。';
      }
      html += '</div>';
      html += '<div class="crs-actions-row crs-pack-upload-row">';
      html += '<input type="file" class="crs-input crs-input--grow" id="acrs-media-pack-file" accept=".zip">';
      html += '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="upload-media-pack"' + (state.saving ? ' disabled' : '') + '>'
        + (state.saving ? '正在上传解包…' : '上传课程包 (.zip)') + '</button>';
      if (ed.hasMediaPack) {
        html += '<a class="crs-pill-btn" href="/?main=courses&course=' + encodeURIComponent(ed.courseId) + '&lesson=' + encodeURIComponent(ed.lessonId) + '&tab=calibrate" target="_blank" rel="noopener noreferrer">前台预览与校准时间轴 ↗</a>';
      }
      html += '</div>';
      html += '<label class="crs-checkbox-label crs-mt-sm"><input type="checkbox" id="acrs-pack-replace-lecture" checked> 同步用课程包内的精校文稿覆盖下方「配套图文讲义」</label>';
    }
    html += '</div>';

    // 区块 3 & 4：配套图文讲义 / 课后作业题目与模板（标签切换，避免双编辑器纵向平铺，修复 #266）
    var activeContentTab = ed.contentTab === 'homework' ? 'homework' : 'lecture';
    html += '<div class="crs-divider"></div>';
    html += '<div class="crs-editor-section crs-editor-tabbed-section">';
    html += '<div class="crs-tabs crs-editor-content-tabs" role="tablist" aria-label="课时内容编辑切换">';
    html += '<button type="button" role="tab" class="crs-tab-btn' + (activeContentTab === 'lecture' ? ' active' : '') + '"'
      + ' id="acrs-tab-lecture" aria-selected="' + (activeContentTab === 'lecture' ? 'true' : 'false') + '" aria-controls="acrs-ls-panel-lecture"'
      + ' data-acrs-act="switch-lesson-tab" data-lesson-tab="lecture">配套图文讲义</button>';
    html += '<button type="button" role="tab" class="crs-tab-btn' + (activeContentTab === 'homework' ? ' active' : '') + '"'
      + ' id="acrs-tab-homework" aria-selected="' + (activeContentTab === 'homework' ? 'true' : 'false') + '" aria-controls="acrs-ls-panel-homework"'
      + ' data-acrs-act="switch-lesson-tab" data-lesson-tab="homework">课后作业题目与模板</button>';
    html += '</div>';

    html += '<div class="crs-editor-tab-panel" id="acrs-ls-panel-lecture" role="tabpanel" aria-labelledby="acrs-tab-lecture"'
      + (activeContentTab === 'lecture' ? '' : ' hidden') + '>';
    html += '<p class="crs-field-hint crs-section-hint">支持所见即所得与 Markdown 排版，可直接粘贴截图自动压缩上传。</p>';
    html += '<div class="crs-editor-host crs-editor-host--lg" id="acrs-ls-lecture-host"></div>';
    html += '</div>';

    html += '<div class="crs-editor-tab-panel" id="acrs-ls-panel-homework" role="tabpanel" aria-labelledby="acrs-tab-homework"'
      + (activeContentTab === 'homework' ? '' : ' hidden') + '>';
    html += '<p class="crs-field-hint crs-section-hint" id="acrs-ls-prompt-hint">'
      + (ed.assignmentMode === 'none'
          ? '当前课后作业要求为「无作业」，学员端不会展示作业区；如提前编写题目，保存后仍会为您保留。'
          : '填写本节作业要求或答题模板，学员进入「课后作业」页签即可看到。')
      + '</p>';
    html += '<div class="crs-editor-host crs-editor-host--md" id="acrs-ls-prompt-host"></div>';
    html += '</div>';
    html += '</div>';

    // 底部操作栏
    html += '<div class="crs-editor-footer">';
    html += '<button type="button" class="crs-pill-btn" data-acrs-act="close-lesson-editor"' + (state.saving ? ' disabled' : '') + '>取消并返回</button>';
    html += '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="save-lesson-page"' + (state.saving ? ' disabled' : '') + '>'
      + (state.saving ? '正在保存…' : '保存课时') + '</button>';
    html += '</div>';

    html += '</div>';
    return html;
  }

  function manageViewHtml(state) {
    if (state.lessonEditor) {
      return lessonEditorViewHtml(state);
    }

    var manageCourses = state.courses.filter(function (c) { return c.canManage; });
    var html = '<div class="crs-admin-split">';

    // 左侧课程列表 + 新建按钮
    html += '<div class="crs-card crs-admin-sidebar">';
    html += '<div class="crs-card-head"><strong class="crs-card-head-title">我负责的课程</strong>'
      + '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="open-new-course">+ 新建课程</button></div>';
    if (!manageCourses.length) {
      html += '<div class="crs-empty">暂无可管理的课程，点击上方新建。</div>';
    } else {
      html += '<div class="crs-course-list">';
      manageCourses.forEach(function (c) {
        var active = String(state.selectedCourseId) === String(c.id);
        html += '<button type="button" class="crs-lesson-item crs-course-nav-item' + (active ? ' active' : '') + '" data-acrs-act="select-course" data-course-id="' + esc(c.id) + '">';
        html += '<span class="crs-course-nav-head"><span class="crs-node-tag crs-node-tag--course">课程</span><span class="crs-lesson-title">' + esc(c.title) + '</span></span>';
        html += '<span class="crs-lesson-meta">' + esc(labelOf(STATUS_LABELS, c.status)) + ' · ' + esc(labelOf(ACCESS_LABELS, c.accessLevel)) + ' · ' + esc(c.lessonCount) + ' 节</span>';
        html += '</button>';
      });
      html += '</div>';
    }
    html += '</div>';

    // 右侧课程详情编排（三级逻辑节点清晰分层：课程 -> 章节 -> 课时，修复 #227）
    html += '<div class="crs-admin-detail-stack">';
    if (!state.courseDetail) {
      html += '<div class="crs-card crs-admin-detail"><div class="crs-empty">请从左侧选择一门课程进行排课与权限管理。</div></div>';
    } else {
      var d = state.courseDetail;
      var c = d.course;
      var chapters = d.chapters || [];
      var totalLessons = 0;
      chapters.forEach(function (ch) { totalLessons += (ch.lessons || []).length; });

      // 一级节点：课程总览与基础设置卡片（填好后默认收起，聚焦下方章节与课时编排，修复 #228）
      var settingsExpanded = !!state.courseSettingsExpanded;
      html += '<section class="crs-card crs-admin-detail crs-course-node-card' + (settingsExpanded ? '' : ' crs-course-node-card--collapsed') + '">';
      html += '<div class="crs-node-course-banner' + (settingsExpanded ? '' : ' crs-node-course-banner--collapsed') + '">';
      html += '<div class="crs-node-course-banner-main">'
        + '<span class="crs-node-tag crs-node-tag--course">课程</span>'
        + '<h3 class="crs-node-course-title">' + esc(c.title) + '</h3>'
        + '<span class="crs-badge' + statusBadgeClass(c.status) + '">' + esc(labelOf(STATUS_LABELS, c.status)) + '</span>'
        + '<span class="crs-badge crs-badge--login">' + esc(labelOf(ACCESS_LABELS, c.accessLevel)) + '</span>'
        + '</div>';
      html += '<div class="crs-node-course-banner-right">'
        + '<div class="crs-node-course-stats">共 <strong>' + chapters.length + '</strong> 章 · <strong>' + totalLessons + '</strong> 节课时</div>'
        + '<button type="button" class="crs-pill-btn crs-course-settings-toggle" data-acrs-act="toggle-course-settings"'
        + ' aria-expanded="' + (settingsExpanded ? 'true' : 'false') + '" aria-controls="acrs-course-settings-body">'
        + (settingsExpanded ? '收起课程设置 ▴' : '展开课程设置 ▾') + '</button>'
        + '</div>';
      html += '</div>';

      html += '<div class="crs-course-settings-body" id="acrs-course-settings-body"' + (settingsExpanded ? '' : ' hidden') + '>';
      html += '<div class="crs-form-grid crs-form-grid--3">';
      html += '<div class="crs-field"><label for="acrs-course-title">课程标题</label><input class="crs-input" id="acrs-course-title" value="' + esc(c.title) + '"></div>';
      html += '<div class="crs-field"><label for="acrs-course-access">访问档位</label><select class="crs-select" id="acrs-course-access">'
        + '<option value="public"' + (c.accessLevel === 'public' ? ' selected' : '') + '>公开免费</option>'
        + '<option value="login"' + (c.accessLevel === 'login' ? ' selected' : '') + '>登录免费</option>'
        + '<option value="paid_member"' + (c.accessLevel === 'paid_member' ? ' selected' : '') + '>付费社群会员</option>'
        + '<option value="enrolled_only"' + (c.accessLevel === 'enrolled_only' ? ' selected' : '') + '>指定白名单</option>'
        + '</select></div>';
      html += '<div class="crs-field"><label for="acrs-course-status">发布状态</label><select class="crs-select" id="acrs-course-status">'
        + '<option value="draft"' + (c.status === 'draft' ? ' selected' : '') + '>草稿</option>'
        + '<option value="published"' + (c.status === 'published' ? ' selected' : '') + '>已发布</option>'
        + '<option value="archived"' + (c.status === 'archived' ? ' selected' : '') + '>已归档下架</option>'
        + '</select></div>';
      html += '</div>';
      html += '<div class="crs-field crs-mt-sm"><label for="acrs-course-summary">课程简介</label><textarea class="crs-textarea" id="acrs-course-summary" rows="2">' + esc(c.summary) + '</textarea></div>';
      html += '<div class="crs-actions-row crs-actions-row--between">'
        + '<label class="crs-checkbox-label"><input type="checkbox" id="acrs-course-bili-link"' + (c.showBilibiliLink ? ' checked' : '') + '> 展示「去 B 站打开高清原片 ↗」链接</label>'
        + '<div class="crs-btn-cluster">'
        + '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="save-course">保存课程设置</button>'
        + '<button type="button" class="crs-pill-btn crs-pill-btn--danger" data-acrs-act="delete-course">删除课程（零作业可用）</button>'
        + '</div></div>';
      html += '</div>';
      html += '</section>';

      // 二级与三级节点：章节容器 -> 缩进课时树
      html += '<section class="crs-card crs-admin-detail crs-admin-module-card crs-Outline-card">';
      html += '<div class="crs-admin-module-head">'
        + '<div class="crs-admin-module-head-main">'
        + '<span class="crs-admin-module-kicker">目录编排</span>'
        + '<h4 class="crs-admin-module-title">课程目录（章节与课时）</h4>'
        + '<span class="crs-admin-module-count">' + chapters.length + ' 章 · ' + totalLessons + ' 课时</span>'
        + '</div>'
        + '<span class="crs-admin-module-legend"><span class="crs-node-tag crs-node-tag--course">课程</span> &rsaquo; <span class="crs-node-tag crs-node-tag--chapter">章节</span> &rsaquo; <span class="crs-node-tag crs-node-tag--lesson">课时</span></span>'
        + '</div>';
      html += '<div class="crs-actions-row crs-chapter-create-bar">'
        + '<input class="crs-input crs-input--grow" id="acrs-new-chapter-title" placeholder="输入新章节名称（例如：第一章 财报阅读基础）…">'
        + '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="add-chapter">+ 添加章节</button>'
        + '</div>';

      if (!chapters.length) {
        html += '<div class="crs-empty crs-outline-empty">当前课程尚未添加任何章节，请先在上方输入章节名称并点击「+ 添加章节」。</div>';
      } else {
        html += '<div class="crs-chapter-list">';
        chapters.forEach(function (ch, chIdx) {
          var chNo = chIdx + 1;
          var lessons = ch.lessons || [];
          html += '<div class="crs-chapter-node" data-chapter-node="' + esc(ch.id) + '">';
          html += '<div class="crs-chapter-node-head">';
          html += '<div class="crs-chapter-node-title-wrap">'
            + '<span class="crs-node-tag crs-node-tag--chapter">第 ' + chNo + ' 章</span>'
            + '<strong class="crs-chapter-node-title">' + esc(ch.title) + '</strong>'
            + (ch.status && ch.status !== 'published' ? '<span class="crs-badge' + statusBadgeClass(ch.status) + '">' + esc(labelOf(STATUS_LABELS, ch.status)) + '</span>' : '')
            + '<span class="crs-chapter-node-count">共 ' + lessons.length + ' 节课时</span>'
            + '</div>';
          html += '<div class="crs-chapter-node-actions">'
            + '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="open-new-lesson" data-chapter-id="' + esc(ch.id) + '">+ 新增课时</button>'
            + '<button type="button" class="crs-pill-btn" data-acrs-act="edit-chapter" data-chapter-id="' + esc(ch.id) + '">编辑章节</button>'
            + '<button type="button" class="crs-pill-btn crs-pill-btn--danger" data-acrs-act="delete-chapter" data-chapter-id="' + esc(ch.id) + '">删章节</button>'
            + '</div></div>';

          html += '<div class="crs-lesson-tree">';
          if (!lessons.length) {
            html += '<div class="crs-lesson-tree-empty">本章下暂无课时，点击右上角「+ 新增课时」添加第一节课。</div>';
          } else {
            lessons.forEach(function (l, lsIdx) {
              var lsCode = chNo + '.' + (lsIdx + 1);
              var st = l.homeworkStats || { submitted: 0, needsRevision: 0, passed: 0 };
              html += '<div class="crs-lesson-node" data-lesson-node="' + esc(l.id) + '">';
              html += '<div class="crs-lesson-node-main">';
              html += '<div class="crs-lesson-node-header">'
                + '<span class="crs-node-tag crs-node-tag--lesson">课时 ' + lsCode + '</span>'
                + '<strong class="crs-lesson-node-title">' + esc(l.title) + '</strong>'
                + '<span class="crs-badge' + statusBadgeClass(l.status) + '">' + esc(labelOf(STATUS_LABELS, l.status)) + '</span>'
                + (l.isFreePreview ? '<span class="crs-badge crs-badge--public">免费试看</span>' : '')
                + (l.videoBvid ? '<span class="crs-badge">视频 ' + esc(l.videoBvid) + ' · 第' + esc(l.videoPage) + '集</span>' : '')
                + '<span class="crs-badge">' + esc(labelOf(ASSIGNMENT_LABELS, l.assignmentMode)) + '</span>'
                + '</div>';
              if (l.assignmentMode !== 'none') {
                html += '<div class="crs-lesson-node-sub">作业进度：待批改 ' + st.submitted + ' · 待订正 ' + st.needsRevision + ' · 已通过 ' + st.passed
                  + ' ｜ 收件：<strong>' + (l.submissionState === 'open' ? '开放中' : '已截止') + '</strong>'
                  + ' ｜ 互看：<strong>' + (l.peerShareState === 'shared' ? '已公开互看' : '私密') + '</strong></div>';
              }
              html += '</div>';

              html += '<div class="crs-lesson-node-actions">';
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
          }
          html += '</div></div>';
        });
        html += '</div>';
      }
      html += '</section>';

      // 模块 3：授课团队（负责人与助教）独立卡片，与学员白名单清晰区分（修复 #239）
      var staffList = d.staff || [];
      html += '<section class="crs-card crs-admin-detail crs-admin-module-card" data-course-module="staff">';
      html += '<div class="crs-admin-module-head">'
        + '<div class="crs-admin-module-head-main">'
        + '<span class="crs-admin-module-kicker">授课团队</span>'
        + '<h4 class="crs-admin-module-title">课程负责人与助教</h4>'
        + '<span class="crs-admin-module-count">' + staffList.length + ' 人</span>'
        + '</div>'
        + '</div>';
      html += '<div class="crs-actions-row crs-picker-bar">'
        + userPickerHtml('staff', '点击下拉选择或输入昵称/用户名搜索…')
        + '<select class="crs-select" id="acrs-staff-role"><option value="grader">助教（仅批改）</option><option value="manager">课程负责人</option></select>'
        + '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="add-staff">+ 添加人员</button></div>';
      if (staffList.length) {
        html += '<div class="crs-member-list">';
        staffList.forEach(function (s) {
          html += '<div class="crs-member-row"><span>' + esc(s.nickname) + ' (' + esc(s.username) + ') · <strong>' + esc(labelOf(STAFF_ROLE_LABELS, s.staff_role)) + '</strong></span>'
            + '<button type="button" class="crs-pill-btn crs-pill-btn--danger" data-acrs-act="remove-staff" data-staff-id="' + esc(s.id) + '">移除</button></div>';
        });
        html += '</div>';
      }
      html += '</section>';

      // 模块 4：学员白名单（单课特批 / 训练营）独立卡片（修复 #239）
      var enrollList = d.enrollments || [];
      html += '<section class="crs-card crs-admin-detail crs-admin-module-card" data-course-module="enrollments">';
      html += '<div class="crs-admin-module-head">'
        + '<div class="crs-admin-module-head-main">'
        + '<span class="crs-admin-module-kicker">学员权限</span>'
        + '<h4 class="crs-admin-module-title">单课特批 / 训练营白名单</h4>'
        + '<span class="crs-admin-module-count">' + enrollList.length + ' 人</span>'
        + '</div>'
        + '</div>';
      html += '<div class="crs-actions-row crs-picker-bar">'
        + userPickerHtml('enroll', '点击下拉选择或输入学员昵称/用户名搜索…')
        + '<input class="crs-input crs-input--note" id="acrs-enroll-note" placeholder="备注（选填）">'
        + '<button type="button" class="crs-pill-btn crs-pill-btn--primary" data-acrs-act="add-enroll">+ 加入白名单</button></div>';
      if (enrollList.length) {
        html += '<div class="crs-member-list">';
        enrollList.forEach(function (en) {
          html += '<div class="crs-member-row"><span>' + esc(en.nickname) + ' (' + esc(en.username) + ') · ' + esc(labelOf(ENROLL_STATUS_LABELS, en.status))
            + (en.note ? (' · ' + esc(en.note)) : '') + '</span>'
            + '<button type="button" class="crs-pill-btn" data-acrs-act="toggle-enroll" data-enroll-id="' + esc(en.id) + '" data-next="' + (en.status === 'active' ? 'revoked' : 'active') + '">'
            + (en.status === 'active' ? '撤回授权' : '恢复授权') + '</button></div>';
        });
        html += '</div>';
      }
      html += '</section>';
    }
    html += '</div></div>';
    return html;
  }

  function gradingViewHtml(state) {
    var gradableCourses = state.courses.filter(function (c) { return c.canGrade; });
    var html = '<div class="crs-admin-split">';

    // 左侧待批改队列
    html += '<div class="crs-card crs-admin-sidebar">';
    html += '<div class="crs-form-grid">';
    html += '<div class="crs-field"><label for="acrs-grade-course">筛选课程</label><select class="crs-select" id="acrs-grade-course">';
    html += '<option value="">全部我可批改的课程</option>';
    gradableCourses.forEach(function (c) {
      html += '<option value="' + esc(c.id) + '"' + (String(state.gradingCourseFilter) === String(c.id) ? ' selected' : '') + '>' + esc(c.title) + '</option>';
    });
    html += '</select></div>';
    html += '<div class="crs-field"><label for="acrs-grade-status">作业状态</label><select class="crs-select" id="acrs-grade-status">'
      + '<option value="submitted"' + (state.gradingStatusFilter === 'submitted' ? ' selected' : '') + '>待批改 (' + (state.workbenchCounts.submitted || 0) + ')</option>'
      + '<option value="needs_revision"' + (state.gradingStatusFilter === 'needs_revision' ? ' selected' : '') + '>待订正 (' + (state.workbenchCounts.needs_revision || 0) + ')</option>'
      + '<option value="passed"' + (state.gradingStatusFilter === 'passed' ? ' selected' : '') + '>已通过 (' + (state.workbenchCounts.passed || 0) + ')</option>'
      + '<option value="all"' + (state.gradingStatusFilter === 'all' ? ' selected' : '') + '>全部 (' + (state.workbenchCounts.total || 0) + ')</option>'
      + '</select></div>';
    html += '</div>';

    if (!state.workbenchItems.length) {
      html += '<div class="crs-empty">当前筛选下暂无作业。</div>';
    } else {
      html += '<div class="crs-course-list crs-mt-sm">';
      state.workbenchItems.forEach(function (it) {
        var active = String(state.selectedHomeworkId) === String(it.id);
        html += '<button type="button" class="crs-lesson-item' + (active ? ' active' : '') + '" data-acrs-act="open-hw" data-hw-id="' + esc(it.id) + '">';
        html += '<span class="crs-lesson-title">' + esc(it.studentNickname) + ' · ' + esc(it.lessonTitle) + '</span>';
        html += '<span class="crs-lesson-meta">' + esc(it.courseTitle) + ' · 第 ' + esc(it.activeAttemptNo || it.lastAllocatedAttemptNo) + ' 轮 · ' + esc(labelOf(HW_STATUS_LABELS, it.status)) + '</span>';
        html += '</button>';
      });
      html += '</div>';
    }
    html += '</div>';

    // 右侧作业详情与批改编辑器
    html += '<div class="crs-card crs-admin-detail">';
    var hw = state.homeworkDetail;
    if (!hw) {
      html += '<div class="crs-empty">请从左侧选择一份学生作业进行批改。</div>';
    } else {
      html += '<div class="crs-actions-row crs-actions-row--head"><h3 class="crs-section-title">' + esc(hw.studentNickname) + '（' + esc(hw.studentUsername) + '）· ' + esc(hw.lessonTitle) + '</h3>'
        + '<span class="crs-badge">' + esc(labelOf(HW_STATUS_LABELS, hw.status)) + '</span></div>';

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
        html += '<div class="crs-actions-row crs-actions-row--head"><strong>第 ' + esc(att.attemptNo) + ' 轮</strong>'
          + '<span class="crs-badge">' + esc(labelOf(ATTEMPT_STATE_LABELS, att.attemptState)) + '</span>'
          + (att.submittedAfterPeerView ? '<span class="crs-badge crs-badge--revision">看过公开答案后特批提交</span>' : '')
          + '</div>';
        html += '<div class="crs-markdown-body" data-acrs-md="att-' + esc(att.attemptNo) + '"></div>';
        (att.reviews || []).forEach(function (rev) {
          html += '<div class="crs-review-box"><div class="crs-actions-row crs-actions-row--head"><strong>第 ' + esc(rev.versionNo) + ' 版评语（' + esc(labelOf(REVISION_KIND_LABELS, rev.revisionKind)) + '）</strong>'
            + '<span class="crs-badge">' + esc(labelOf(REVIEW_RESULT_LABELS, rev.reviewResult)) + '</span><span>' + esc(rev.reviewerName) + '</span></div>'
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
        html += '<h4 class="crs-section-heading">批改第 ' + esc(hw.activeAttemptNo) + ' 轮作业</h4>';
        html += '<div class="crs-field"><label for="acrs-review-result">三档结论</label><select class="crs-select" id="acrs-review-result">'
          + '<option value="excellent"' + (state.teacherDraftResult === 'excellent' ? ' selected' : '') + '>优秀通过</option>'
          + '<option value="pass"' + (state.teacherDraftResult === 'pass' ? ' selected' : '') + '>✓ 合格通过</option>'
          + '<option value="needs_revision"' + (state.teacherDraftResult === 'needs_revision' ? ' selected' : '') + '>↩ 打回订正重交</option>'
          + '</select></div>';
        html += '<div class="crs-editor-host crs-mt-sm" id="acrs-teacher-editor-host"></div>';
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
      + '<div class="crs-field"><label for="m-crs-title">课程标题</label><input class="crs-input" id="m-crs-title" placeholder="例如：可转债投资实操课"></div>'
      + '<div class="crs-field"><label for="m-crs-access">访问档位</label><select class="crs-select" id="m-crs-access">'
      + '<option value="paid_member">付费社群会员</option>'
      + '<option value="public">公开免费</option>'
      + '<option value="login">登录免费</option>'
      + '<option value="enrolled_only">指定白名单</option></select></div>'
      + '<div class="crs-field"><label for="m-crs-summary">课程简介</label><textarea class="crs-textarea" id="m-crs-summary" rows="3"></textarea></div>'
      + '</div>';
    openCourseAdminModal('新建在线课程', bodyHtml, '创建', function () {
      var title = (document.getElementById('m-crs-title') || {}).value || '';
      title = title.trim();
      if (!title) {
        toast('请输入课程标题');
        return;
      }
      var accessLevel = (document.getElementById('m-crs-access') || {}).value || 'paid_member';
      var summary = ((document.getElementById('m-crs-summary') || {}).value || '').trim();
      if (typeof global.closeAdminModal === 'function') global.closeAdminModal();
      global.AdminCoursesPresenter.createCourse({ title: title, accessLevel: accessLevel, summary: summary, status: 'draft' });
    });
  }

  function openChapterEditModal(courseId, chapter) {
    if (!chapter) return;
    var status = chapter.status || 'published';
    var sortOrder = Number.isFinite(Number(chapter.sortOrder)) ? Number(chapter.sortOrder) : 0;
    var bodyHtml = '<div class="crs-form-grid">'
      + '<div class="crs-field"><label for="m-ch-title">章节名称</label>'
      + '<input class="crs-input" id="m-ch-title" value="' + esc(chapter.title || '') + '" placeholder="例如：第一章 财报阅读基础"></div>'
      + '<div class="crs-field"><label for="m-ch-status">发布状态</label><select class="crs-select" id="m-ch-status">'
      + '<option value="published"' + (status === 'published' ? ' selected' : '') + '>已发布（学员可见）</option>'
      + '<option value="draft"' + (status === 'draft' ? ' selected' : '') + '>草稿（仅后台可见）</option>'
      + '<option value="archived"' + (status === 'archived' ? ' selected' : '') + '>已归档</option>'
      + '</select></div>'
      + '<div class="crs-field"><label for="m-ch-sort">排序序号（越小越靠前）</label>'
      + '<input class="crs-input" id="m-ch-sort" type="number" value="' + esc(sortOrder) + '"></div>'
      + '</div>';
    openCourseAdminModal('编辑章节', bodyHtml, '保存章节', function () {
      var titleEl = document.getElementById('m-ch-title');
      var title = titleEl ? String(titleEl.value || '').trim() : '';
      if (!title || title.length > 120) {
        toast('章节名称长度需为 1–120 字');
        if (titleEl) titleEl.focus();
        return;
      }
      var nextStatus = (document.getElementById('m-ch-status') || {}).value || 'published';
      var sortRaw = (document.getElementById('m-ch-sort') || {}).value;
      var nextSort = parseInt(sortRaw, 10);
      if (Number.isNaN(nextSort)) nextSort = 0;
      if (typeof global.closeAdminModal === 'function') global.closeAdminModal();
      global.AdminCoursesPresenter.updateChapter(courseId, chapter.id, {
        title: title,
        status: nextStatus,
        sortOrder: nextSort,
      });
    });
  }

  function openErrataModal(attemptNo, latestVer, latestRes) {
    var bodyHtml = '<div class="crs-form-grid">'
      + '<div class="crs-field"><label for="m-errata-md">补充/勘误评语（将追加为第 ' + (Number(latestVer) + 1) + ' 版，保留原版历史）</label>'
      + '<textarea class="crs-textarea" id="m-errata-md" rows="5" placeholder="输入补充或勘误评语…"></textarea></div>'
      + '</div>';
    openCourseAdminModal('追加评语勘误（第 ' + attemptNo + ' 轮）', bodyHtml, '发布勘误版本', function () {
      var md = ((document.getElementById('m-errata-md') || {}).value || '').trim();
      if (!md) {
        toast('请输入补充或勘误评语');
        return;
      }
      if (typeof global.closeAdminModal === 'function') global.closeAdminModal();
      global.AdminCoursesPresenter.appendErrata(Number(attemptNo), Number(latestVer), latestRes, md);
    });
  }

  function hydrateLessonEditors(root, state) {
    if (state.sub !== 'manage' || !state.lessonEditor) {
      destroyLessonEditors();
      return;
    }
    var ed = state.lessonEditor;
    var lectureHost = root.querySelector('#acrs-ls-lecture-host');
    var promptHost = root.querySelector('#acrs-ls-prompt-host');
    if (!lectureHost || !promptHost || !global.CourseEditor) {
      destroyLessonEditors();
      return;
    }
    var key = ed.courseId + ':' + ed.chapterId + ':' + (ed.lessonId || 'new');
    destroyLessonEditors();
    lessonEditorMountKey = key;

    global.CourseEditor.mount(lectureHost, {
      initialMarkdown: ed.lectureMarkdown || '',
      placeholder: '在此编写本节配套图文讲义，支持粘贴截图与 Markdown 排版…',
      onChange: function (val) { ed.lectureMarkdown = val; },
    }).then(function (inst) {
      if (lessonEditorMountKey === key) lectureEditor = inst;
      else inst.destroy();
    }).catch(function () {});

    global.CourseEditor.mount(promptHost, {
      initialMarkdown: ed.assignmentPromptMd || '',
      placeholder: '在此编写课后作业题目、参考格式或答题模板…',
      onChange: function (val) { ed.assignmentPromptMd = val; },
    }).then(function (inst) {
      if (lessonEditorMountKey === key) promptEditor = inst;
      else inst.destroy();
    }).catch(function () {});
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
    var html = '<div class="crs-shell crs-shell--admin">' + topTabsHtml(state);
    if (state.error) {
      html += '<div class="crs-card"><div class="crs-empty">' + esc(state.error) + '</div></div>';
    } else if (state.sub === 'grading') {
      html += gradingViewHtml(state);
    } else {
      html += manageViewHtml(state);
    }
    html += '</div>';
    root.innerHTML = html;
    hydrateLessonEditors(root, state);
    hydrateGrading(root, state);
  }

  function findChapterInDetail(detail, chapterId) {
    if (!detail || !Array.isArray(detail.chapters)) return null;
    for (var i = 0; i < detail.chapters.length; i++) {
      if (String(detail.chapters[i].id) === String(chapterId)) return detail.chapters[i];
    }
    return null;
  }

  function setVideoMetaHint(root, ed, status, message) {
    if (ed) {
      ed.videoMetaStatus = status || '';
      ed.videoMetaMessage = message || '';
    }
    var hintEl = root && root.querySelector('#acrs-ls-dur-hint');
    if (hintEl) {
      hintEl.className = 'crs-field-hint' + (status === 'ok' ? ' crs-field-hint--ok' : (status === 'warn' ? ' crs-field-hint--warn' : ''));
      hintEl.textContent = message || '粘贴 B 站视频链接后自动读取时长；若自动读取失败也可留空或手动填写（如 18:30）。';
    }
  }

  async function resolveLessonVideoMeta(root, opts) {
    var options = opts || {};
    var P = global.AdminCoursesPresenter;
    var ed = P && P.state && P.state.lessonEditor;
    if (!ed || !P || typeof P.resolveVideoMeta !== 'function') return;
    var videoEl = root.querySelector('#acrs-ls-video');
    var pageEl = root.querySelector('#acrs-ls-page');
    var startEl = root.querySelector('#acrs-ls-start');
    var durEl = root.querySelector('#acrs-ls-dur');
    var rawVideo = videoEl ? String(videoEl.value || '').trim() : String(ed.videoInput || '').trim();
    ed.videoInput = rawVideo;

    if (!rawVideo) {
      if (ed.durationAutoFilled && durEl) {
        durEl.value = '';
        ed.videoDurationLabel = '';
      }
      setVideoMetaHint(root, ed, '', '');
      if (options.manualTrigger) toast('请先输入 B 站视频链接或 BV 号');
      return;
    }

    if (!options.manualTrigger && !/BV[0-9A-Za-z]{10}/.test(rawVideo)) {
      return;
    }

    var seq = ++videoMetaSeq;
    var payload = { videoInput: rawVideo };
    if (options.usePageOverride && pageEl && String(pageEl.value || '').trim() !== '') {
      payload.videoPage = Number(pageEl.value) || 1;
    }
    setVideoMetaHint(root, ed, '', '正在从 B 站读取视频时长…');
    try {
      var res = await P.resolveVideoMeta(payload);
      if (seq !== videoMetaSeq || !P.state.lessonEditor) return;
      if (res && res.page && pageEl && !options.usePageOverride) {
        pageEl.value = String(res.page);
        ed.videoPage = res.page;
      }
      if (res && Number.isInteger(res.startSec) && res.startSec > 0 && startEl && (!Number(startEl.value) || options.manualTrigger)) {
        startEl.value = String(res.startSec);
        ed.videoStartSec = res.startSec;
      }
      if (res && res.autoDetected && res.durationLabel) {
        var curDur = durEl ? String(durEl.value || '').trim() : '';
        if (options.forceOverwrite || !curDur || ed.durationAutoFilled) {
          if (durEl) durEl.value = res.durationLabel;
          ed.videoDurationLabel = res.durationLabel;
          ed.durationAutoFilled = true;
          var extra = res.pageCount > 1 ? ('（共 ' + res.pageCount + ' 集，当前第 ' + res.page + ' 集）') : '';
          setVideoMetaHint(root, ed, 'ok', '已从 B 站自动读取时长：' + res.durationLabel + extra);
        } else {
          setVideoMetaHint(root, ed, 'ok', '已识别 B 站时长 ' + res.durationLabel + '（保留当前手填值，点「自动获取」可覆盖）');
        }
      } else {
        setVideoMetaHint(root, ed, 'warn', '未能自动读取该视频时长，可留空或手动填写（如 18:30）。');
        if (options.manualTrigger) toast('未能自动读取该视频时长，可手动填写');
      }
    } catch (err) {
      if (seq !== videoMetaSeq || !P.state.lessonEditor) return;
      var msg = (err && err.message) || '读取 B 站视频时长失败';
      setVideoMetaHint(root, ed, 'warn', msg);
      if (options.manualTrigger) toast(msg);
    }
  }

  function scheduleVideoMetaResolve(root, opts) {
    if (videoMetaTimer) {
      clearTimeout(videoMetaTimer);
      videoMetaTimer = null;
    }
    var options = opts || {};
    if (options.immediate) {
      resolveLessonVideoMeta(root, options);
      return;
    }
    videoMetaTimer = setTimeout(function () {
      videoMetaTimer = null;
      resolveLessonVideoMeta(root, options);
    }, 320);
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

  function collectLessonFormState(root, ed) {
    if (!ed) return null;
    var titleEl = root.querySelector('#acrs-ls-title');
    var statusEl = root.querySelector('#acrs-ls-status');
    var previewEl = root.querySelector('#acrs-ls-preview');
    var videoEl = root.querySelector('#acrs-ls-video');
    var pageEl = root.querySelector('#acrs-ls-page');
    var startEl = root.querySelector('#acrs-ls-start');
    var durEl = root.querySelector('#acrs-ls-dur');
    var amodeEl = root.querySelector('#acrs-ls-amode');

    ed.title = titleEl ? titleEl.value.trim() : ed.title;
    ed.status = statusEl ? statusEl.value : ed.status;
    ed.isFreePreview = previewEl ? !!previewEl.checked : ed.isFreePreview;
    ed.videoInput = videoEl ? videoEl.value.trim() : ed.videoInput;
    ed.videoPage = pageEl ? (Number(pageEl.value) || 1) : ed.videoPage;
    ed.videoStartSec = startEl ? Math.max(0, Number(startEl.value) || 0) : ed.videoStartSec;
    ed.videoDurationLabel = durEl ? durEl.value.trim() : ed.videoDurationLabel;
    ed.assignmentMode = amodeEl ? amodeEl.value : ed.assignmentMode;
    ed.lectureMarkdown = lectureEditor ? lectureEditor.getValue() : (ed.lectureMarkdown || '');
    ed.assignmentPromptMd = promptEditor ? promptEditor.getValue() : (ed.assignmentPromptMd || '');
    return ed;
  }

  function bindEvents(root) {
    if (root.__acrsBound) return;
    root.__acrsBound = true;

    if (!docOutsideBound && typeof document !== 'undefined') {
      docOutsideBound = true;
      document.addEventListener('click', function (e) {
        var r = document.getElementById('view-courses');
        if (!r) return;
        if (!e.target || !e.target.closest || !e.target.closest('.crs-user-picker')) {
          closeAllPickers(r);
        }
      });
    }

    // 阻止 mousedown 触发输入框失焦，确保鼠标点选下拉项顺畅生效
    root.addEventListener('mousedown', function (e) {
      if (e.target && e.target.closest && e.target.closest('[data-acrs-act="pick-user"]')) {
        e.preventDefault();
      }
    });

    root.addEventListener('focusin', function (e) {
      var input = e.target && e.target.closest && e.target.closest('[data-picker-input]');
      if (!input || !root.contains(input)) return;
      var kind = input.getAttribute('data-picker-input');
      var st = pickerStates[kind];
      if (!st) return;
      var q = st.selected ? '' : String(input.value || '').trim();
      loadPickerUsers(root, kind, q);
    });

    root.addEventListener('input', function (e) {
      var target = e.target;
      if (target && target.id === 'acrs-ls-dur') {
        var Pdur = global.AdminCoursesPresenter;
        if (Pdur && Pdur.state && Pdur.state.lessonEditor) {
          var v = String(target.value || '').trim();
          Pdur.state.lessonEditor.videoDurationLabel = v;
          Pdur.state.lessonEditor.durationAutoFilled = !v;
        }
        return;
      }
      if (target && target.id === 'acrs-ls-video') {
        scheduleVideoMetaResolve(root, { immediate: false, usePageOverride: false });
        return;
      }
      var input = target && target.closest && target.closest('[data-picker-input]');
      if (!input || !root.contains(input)) return;
      var kind = input.getAttribute('data-picker-input');
      var st = pickerStates[kind];
      if (!st) return;
      st.query = input.value;
      if (st.selected) {
        st.selected = null;
        syncPickerClearButton(root, kind);
      }
      if (st.timer) clearTimeout(st.timer);
      var keyword = String(input.value || '').trim();
      st.timer = setTimeout(function () {
        loadPickerUsers(root, kind, keyword);
      }, 150);
    });

    root.addEventListener('keydown', function (e) {
      var input = e.target && e.target.closest && e.target.closest('[data-picker-input]');
      if (!input || !root.contains(input)) return;
      var kind = input.getAttribute('data-picker-input');
      var st = pickerStates[kind];
      if (!st) return;
      if (e.key === 'Escape') {
        st.open = false;
        st.activeIdx = -1;
        renderPickerDropdown(root, kind);
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!st.open) {
          loadPickerUsers(root, kind, st.selected ? '' : String(input.value || '').trim());
          return;
        }
        if (st.items.length) {
          st.activeIdx = (st.activeIdx + 1) % st.items.length;
          renderPickerDropdown(root, kind);
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (st.open && st.items.length) {
          st.activeIdx = (st.activeIdx - 1 + st.items.length) % st.items.length;
          renderPickerDropdown(root, kind);
        }
        return;
      }
      if (e.key === 'Enter' && st.open && st.items.length) {
        e.preventDefault();
        var pickIdx = st.activeIdx >= 0 ? st.activeIdx : 0;
        if (st.items[pickIdx]) selectPickerUser(root, kind, st.items[pickIdx]);
      }
    });

    root.addEventListener('click', async function (e) {
      var btn = e.target.closest('[data-acrs-act]');
      if (!btn || !root.contains(btn)) return;
      var act = btn.getAttribute('data-acrs-act');
      var P = global.AdminCoursesPresenter;
      var state = P.state;

      if (act === 'pick-user') {
        var pk = btn.getAttribute('data-picker-kind');
        selectPickerUser(root, pk, {
          username: btn.getAttribute('data-username'),
          nickname: btn.getAttribute('data-nickname'),
        });
        return;
      }
      if (act === 'clear-picker') {
        var ck = btn.getAttribute('data-picker-kind');
        resetPicker(ck);
        var inpClear = root.querySelector('[data-picker-input="' + ck + '"]');
        if (inpClear) {
          inpClear.value = '';
          inpClear.focus();
        }
        syncPickerClearButton(root, ck);
        loadPickerUsers(root, ck, '');
        return;
      }

      if (act === 'sub-manage') { resetPicker('staff'); resetPicker('enroll'); P.switchSub('manage'); return; }
      if (act === 'sub-grading') { resetPicker('staff'); resetPicker('enroll'); P.switchSub('grading'); return; }
      if (act === 'open-new-course') { openCourseCreateModal(); return; }
      if (act === 'select-course') {
        resetPicker('staff');
        resetPicker('enroll');
        P.selectCourse(btn.getAttribute('data-course-id'));
        return;
      }
      if (act === 'toggle-course-settings') {
        P.toggleCourseSettings();
        return;
      }
      if (act === 'save-course' && state.selectedCourseId) {
        var titleEl = root.querySelector('#acrs-course-title');
        var titleVal = titleEl ? titleEl.value.trim() : '';
        if (!titleVal) {
          toast('请输入课程标题');
          if (titleEl) titleEl.focus();
          return;
        }
        P.updateCourse(state.selectedCourseId, {
          title: titleVal,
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
        var chTitle = inp ? inp.value.trim() : '';
        if (!chTitle) {
          toast('请输入新章节名称');
          if (inp) inp.focus();
          return;
        }
        P.createChapter(state.selectedCourseId, chTitle);
        return;
      }
      if (act === 'edit-chapter' && state.selectedCourseId) {
        var chObj = findChapterInDetail(state.courseDetail, btn.getAttribute('data-chapter-id'));
        if (chObj) openChapterEditModal(state.selectedCourseId, chObj);
        return;
      }
      if (act === 'delete-chapter' && state.selectedCourseId) {
        P.deleteChapter(state.selectedCourseId, btn.getAttribute('data-chapter-id'));
        return;
      }
      if (act === 'resolve-video-meta' && state.lessonEditor) {
        scheduleVideoMetaResolve(root, { immediate: true, manualTrigger: true, forceOverwrite: true, usePageOverride: true });
        return;
      }
      if (act === 'open-new-lesson' && state.selectedCourseId) {
        P.openLessonEditor(state.selectedCourseId, btn.getAttribute('data-chapter-id'), null);
        return;
      }
      if (act === 'edit-lesson' && state.selectedCourseId) {
        var l = findLessonInDetail(state.courseDetail, btn.getAttribute('data-lesson-id'));
        if (l) P.openLessonEditor(state.selectedCourseId, l.chapterId, l);
        return;
      }
      if (act === 'close-lesson-editor') {
        P.closeLessonEditor();
        return;
      }
      if (act === 'switch-lesson-tab' && state.lessonEditor) {
        var nextTab = btn.getAttribute('data-lesson-tab') === 'homework' ? 'homework' : 'lecture';
        state.lessonEditor.contentTab = nextTab;
        var lecBtn = root.querySelector('#acrs-tab-lecture');
        var hwBtn = root.querySelector('#acrs-tab-homework');
        var lecPanel = root.querySelector('#acrs-ls-panel-lecture');
        var hwPanel = root.querySelector('#acrs-ls-panel-homework');
        if (lecBtn) {
          lecBtn.classList.toggle('active', nextTab === 'lecture');
          lecBtn.setAttribute('aria-selected', nextTab === 'lecture' ? 'true' : 'false');
        }
        if (hwBtn) {
          hwBtn.classList.toggle('active', nextTab === 'homework');
          hwBtn.setAttribute('aria-selected', nextTab === 'homework' ? 'true' : 'false');
        }
        if (lecPanel) lecPanel.hidden = nextTab !== 'lecture';
        if (hwPanel) hwPanel.hidden = nextTab !== 'homework';
        return;
      }
      if (act === 'upload-media-pack' && state.lessonEditor && state.lessonEditor.lessonId) {
        var fileInp = root.querySelector('#acrs-media-pack-file');
        var packFile = fileInp && fileInp.files && fileInp.files[0];
        if (!packFile) {
          toast('请先选择要上传的 .zip 课程包文件');
          return;
        }
        var replaceChk = root.querySelector('#acrs-pack-replace-lecture');
        var replaceLec = replaceChk ? !!replaceChk.checked : true;
        P.uploadMediaPack(state.lessonEditor.courseId, state.lessonEditor.lessonId, packFile, replaceLec);
        return;
      }
      if (act === 'save-lesson-page' && state.lessonEditor) {
        var ed = collectLessonFormState(root, state.lessonEditor);
        if (!ed.title) {
          toast('请输入课时标题');
          var lsTitleEl = root.querySelector('#acrs-ls-title');
          if (lsTitleEl) lsTitleEl.focus();
          return;
        }
        P.saveLesson(ed.courseId, ed.lessonId, {
          chapterId: ed.chapterId,
          title: ed.title,
          status: ed.status,
          isFreePreview: ed.isFreePreview,
          videoInput: ed.videoInput,
          videoPage: ed.videoPage,
          videoStartSec: ed.videoStartSec,
          videoDurationLabel: ed.videoDurationLabel,
          assignmentMode: ed.assignmentMode,
          lectureMarkdown: ed.lectureMarkdown,
          assignmentPromptMd: ed.assignmentPromptMd,
        });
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
              toast('请填写例外开放说明原因');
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
        var staffUser = resolvePickedUsername(root, 'staff');
        if (!staffUser) {
          toast('请先在下拉列表中搜索并选择要添加的站内人员');
          var staffInput = root.querySelector('[data-picker-input="staff"]');
          if (staffInput) {
            staffInput.focus();
            loadPickerUsers(root, 'staff', String(staffInput.value || '').trim());
          }
          return;
        }
        var roleEl = root.querySelector('#acrs-staff-role');
        var roleVal = roleEl ? roleEl.value : 'grader';
        resetPicker('staff');
        P.addStaff(state.selectedCourseId, staffUser, roleVal);
        return;
      }
      if (act === 'remove-staff' && state.selectedCourseId) {
        P.removeStaff(state.selectedCourseId, btn.getAttribute('data-staff-id'));
        return;
      }
      if (act === 'add-enroll' && state.selectedCourseId) {
        var enrollUser = resolvePickedUsername(root, 'enroll');
        if (!enrollUser) {
          toast('请先在下拉列表中搜索并选择要加入白名单的站内学员');
          var enrollInput = root.querySelector('[data-picker-input="enroll"]');
          if (enrollInput) {
            enrollInput.focus();
            loadPickerUsers(root, 'enroll', String(enrollInput.value || '').trim());
          }
          return;
        }
        var noteEl = root.querySelector('#acrs-enroll-note');
        var enNote = noteEl ? noteEl.value.trim() : '';
        resetPicker('enroll');
        P.addEnrollment(state.selectedCourseId, enrollUser, null, enNote);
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
      if (target && target.id === 'acrs-ls-video' && P.state.lessonEditor) {
        scheduleVideoMetaResolve(root, { immediate: true, usePageOverride: false });
        return;
      }
      if (target && target.id === 'acrs-ls-page' && P.state.lessonEditor) {
        scheduleVideoMetaResolve(root, { immediate: true, usePageOverride: true });
        return;
      }
      if (target && target.id === 'acrs-ls-amode' && P.state.lessonEditor) {
        P.state.lessonEditor.assignmentMode = target.value;
        var hintEl = root.querySelector('#acrs-ls-prompt-hint');
        if (hintEl) {
          hintEl.textContent = target.value === 'none'
            ? '当前课后作业要求为「无作业」，学员端不会展示作业区；如提前编写题目，保存后仍会为您保留。'
            : '填写本节作业要求或答题模板，学员进入「课后作业」页签即可看到。';
        }
        return;
      }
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
