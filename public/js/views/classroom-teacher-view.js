// 模拟股市教师控制台、建场预检、场次详情与投屏视图（2026-12-28 Item 11 拆分自 public/js/classroom.js）
(function (global) {
  'use strict';

  function createClassroomTeacherView(ctx) {
    const {
      state, api, P, $, escapeText, setVisible, showBanner, confirmDialog,
      renderTabs, switchTab, connectTeacherSse, disconnectTeacherSse,
      stopTeacherFallbackPolling, scheduleTeacherDetailRefresh,
      captureScrollPosition, restoreScrollPosition, loadLobby, disconnectSse,
    } = ctx;

  // ---------- 教师端控制台 & 投屏 ----------

  const ROUND_STATUS_LABELS = {
    pending: '未开盘',
    configuring: '配置中',
    locked: '已锁单',
    revealed: '已揭晓',
    completed: '已结课',
    active: '进行中',
  };
  const SUBMIT_STATUS_LABELS = {
    submitted: '已提交',
    draft: '草稿待提交',
    unsubmitted: '未提交',
    not_submitted: '未提交',
    pending: '未提交',
    ineligible: '本轮未参排',
  };
  function formatRoundStatus(status) {
    return ROUND_STATUS_LABELS[status] || status || '—';
  }
  function formatSubmitStatus(status) {
    return SUBMIT_STATUS_LABELS[status] || status || '—';
  }

  const TEACHER_PAGE_SIZE = 10;

  function renderTeacherClassroomList() {
    const list = $('teacher-classroom-list');
    if (!list) return;
    list.textContent = '';
    const pageItems = state.teacherClassrooms || [];
    const total = Number(state.teacherTotal || pageItems.length);
    const totalPages = Math.max(1, Number(state.teacherTotalPages || Math.ceil(total / TEACHER_PAGE_SIZE)));

    pageItems.forEach(function (c) {
      const row = document.createElement('div');
      row.className = 'classroom-btn-group';
      row.style.marginBottom = '8px';
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = Number(state.teacherClassroomId) === Number(c.classroom_id);
      btn.className = 'cr-btn' + (isSelected ? ' cr-btn-primary' : '');
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      btn.textContent = c.title + '（' + c.classroom_code + ' · 第 ' + c.current_round + ' 轮 · ' + formatRoundStatus(c.status) + ' · ' + c.member_count + ' 人）';
      btn.addEventListener('click', function () {
        state.teacherClassroomId = Number(c.classroom_id);
        state.teacherData = null;
        $('teacher-active-panel').hidden = true;
        renderTeacherClassroomList();
        loadTeacherDetail();
        renderTabs();
      });
      row.appendChild(btn);

      if (c.status !== 'completed') {
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'cr-btn cr-btn-sm';
        closeBtn.textContent = '关闭场次';
        closeBtn.addEventListener('click', async function () {
          if (!await confirmDialog('确定关闭场次「' + c.title + '」？关闭后学员将无法再加入、保存草稿或提交配置。', {
            title: '关闭场次', confirmText: '关闭场次', danger: true,
          })) return;
          try {
            await api.adminClose(c.classroom_id);
          } catch (e) {
            showBanner('关闭场次失败：' + e.message);
            return;
          }
          try {
            await loadTeacherConsole({ throwOnError: true });
            await loadLobby({ throwOnError: true });
            renderTabs();
            showBanner('场次已关闭', false);
          } catch (e) {
            showBanner('场次已关闭，但列表刷新失败，请手动刷新页面：' + e.message);
          }
        });
        row.appendChild(closeBtn);
      }

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'cr-btn cr-btn-danger cr-btn-sm';
      delBtn.textContent = '删除场次';
      delBtn.addEventListener('click', async function () {
        if (!await confirmDialog('确定永久删除场次「' + c.title + '（' + c.classroom_code + '）」及其所有学员与轮次数据？此操作不可恢复。', {
          title: '删除场次', confirmText: '永久删除', danger: true,
        })) return;
        try {
          await api.adminDelete(c.classroom_id);
        } catch (e) {
          showBanner('删除场次失败：' + e.message);
          return;
        }
        if (Number(state.teacherClassroomId) === Number(c.classroom_id)) {
          state.teacherClassroomId = null;
          state.teacherData = null;
          disconnectTeacherSse();
          $('teacher-active-panel').hidden = true;
        }
        if (Number(state.classroomId) === Number(c.classroom_id)) {
          state.classroomId = null;
          state.studentData = null;
          disconnectSse();
        }
        try {
          await loadTeacherConsole({ throwOnError: true });
          await loadLobby({ throwOnError: true });
          renderTabs();
          showBanner('场次已删除', false);
        } catch (e) {
          showBanner('场次已删除，但列表刷新失败，请手动刷新页面：' + e.message);
        }
      });
      row.appendChild(delBtn);

      list.appendChild(row);
    });

    if (total > TEACHER_PAGE_SIZE || totalPages > 1) {
      const pager = document.createElement('div');
      pager.className = 'classroom-btn-group';
      pager.style.marginTop = '10px';
      const prevBtn = makeActionBtn('上一页', 'cr-btn cr-btn-sm', function () {
        if (state.teacherPage > 1) {
          loadTeacherConsole(state.teacherPage - 1);
        }
      });
      prevBtn.disabled = state.teacherPage <= 1;
      const info = document.createElement('span');
      info.className = 'classroom-badge';
      info.textContent = '第 ' + state.teacherPage + ' / ' + totalPages + ' 页（共 ' + total + ' 场）';
      const nextBtn = makeActionBtn('下一页', 'cr-btn cr-btn-sm', function () {
        if (state.teacherPage < totalPages) {
          loadTeacherConsole(state.teacherPage + 1);
        }
      });
      nextBtn.disabled = state.teacherPage >= totalPages;
      pager.appendChild(prevBtn);
      pager.appendChild(info);
      pager.appendChild(nextBtn);
      list.appendChild(pager);
    }
  }

  async function loadTeacherConsole(pageOrOpts, opts) {
    if (!state.isAdmin) return;
    let page = pageOrOpts;
    if (pageOrOpts && typeof pageOrOpts === 'object') {
      opts = pageOrOpts;
      page = undefined;
    }
    const targetPage = Math.max(1, Number(page || state.teacherPage || 1));
    try {
      const data = await api.adminList(targetPage, TEACHER_PAGE_SIZE);
      const items = data.items || [];
      const total = Number(data.total != null ? data.total : items.length);
      const totalPages = Math.max(1, Number(data.totalPages || Math.ceil(total / TEACHER_PAGE_SIZE)));
      if (!items.length && targetPage > 1 && total > 0) {
        return loadTeacherConsole(totalPages, opts);
      }
      state.teacherPage = Number(data.page || targetPage);
      state.teacherTotal = total;
      state.teacherTotalPages = totalPages;
      state.teacherClassrooms = items;
      renderTeacherClassroomList();
      if (state.teacherClassroomId) {
        await loadTeacherDetail(opts);
      } else {
        disconnectTeacherSse();
        $('teacher-active-panel').hidden = true;
      }
    } catch (e) {
      showBanner('加载教师控制台失败：' + e.message);
      if (opts && opts.throwOnError) throw e;
    }
  }

  let teacherOptionsState = {
    availableWindows: [],
    industries: [],
    optionsReqSeq: 0,
    sampleReqSeq: 0,
    previewReqSeq: 0,
    activePreview: null,
    confirmRequestId: null,
    action: null,
    realReady: false,
    sampledDataVersion: null,
    blindAliasSeed: makeConfirmRequestId(),
    sampling: false,
    samplingYear: null,
    samplingRequest: null,
  };

  function syncTeacherCreationButtons() {
    const canCreate = $('teacher-new-mode').value !== 'real'
      || (teacherOptionsState.realReady && !teacherOptionsState.sampling);
    $('btn-teacher-create').hidden = Boolean(teacherOptionsState.activePreview);
    $('btn-teacher-confirm').hidden = !teacherOptionsState.activePreview;
    for (const id of ['btn-teacher-preview', 'btn-teacher-create', 'btn-teacher-confirm']) {
      $(id).disabled = Boolean(teacherOptionsState.action) || !canCreate;
    }
  }

  function setTeacherRealCreateEnabled(enabled) {
    teacherOptionsState.realReady = enabled;
    syncTeacherCreationButtons();
  }

  function showTeacherCreationStatus(text, busy = false) {
    $('teacher-create-status').textContent = text;
    $('teacher-create-progress').hidden = !busy;
  }

  function renderTeacherCompanyNames() {
    const blind = $('teacher-new-blind').checked;
    Array.from($('teacher-industry-rows').children).forEach(function (row, groupIndex) {
      const industry = row.querySelector('.teacher-ind-name').value;
      row.querySelectorAll('.teacher-ind-code').forEach(function (input, stockIndex) {
        const code = input.dataset.stockCode || '';
        input.readOnly = blind;
        input.placeholder = blind ? '虚构公司' + (stockIndex + 1) : '股票代码' + (stockIndex + 1);
        input.value = blind && code
          ? window.classroomCompanyName(teacherOptionsState.blindAliasSeed, industry, groupIndex * 3 + stockIndex)
          : code;
      });
    });
  }

  function makeConfirmRequestId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'cfm_' + crypto.randomUUID();
    }
    return 'cfm_' + Date.now() + '_' + Math.random().toString(16).slice(2, 10);
  }

  function invalidateTeacherPreview() {
    teacherOptionsState.optionsReqSeq++;
    teacherOptionsState.sampleReqSeq++;
    teacherOptionsState.previewReqSeq++;
    teacherOptionsState.activePreview = null;
    teacherOptionsState.confirmRequestId = null;
    syncTeacherCreationButtons();
    if ($('teacher-preview-result')) $('teacher-preview-result').textContent = '';
    showTeacherCreationStatus('');
  }

  function initTeacherIndustryRows() {
    const wrap = $('teacher-industry-rows');
    if (!wrap || wrap.children.length > 0) return;
    for (let idx = 0; idx < 4; idx++) {
      const row = document.createElement('div');
      row.className = 'teacher-industry-row';
      row.dataset.indIdx = String(idx);

      const sel = document.createElement('select');
      sel.className = 'cr-input teacher-ind-select';
      sel.hidden = true;
      sel.addEventListener('change', function () {
        const opt = sel.options[sel.selectedIndex];
        const nameEl = row.querySelector('.teacher-ind-name');
        if (nameEl && opt && opt.dataset.name) nameEl.value = opt.dataset.name;
        row.dataset.industryNodeId = sel.value || '';
        renderTeacherCompanyNames();
        invalidateTeacherPreview();
      });
      row.appendChild(sel);

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'cr-input teacher-ind-name';
      nameInput.value = '';
      nameInput.placeholder = '行业' + (idx + 1);
      nameInput.maxLength = 16;
      nameInput.addEventListener('input', function () { renderTeacherCompanyNames(); invalidateTeacherPreview(); });
      row.appendChild(nameInput);

      for (let j = 0; j < 3; j++) {
        const codeInput = document.createElement('input');
        codeInput.type = 'text';
        codeInput.className = 'cr-input teacher-ind-code';
        codeInput.value = '';
        codeInput.placeholder = '股票代码' + (j + 1);
        codeInput.maxLength = 16;
        codeInput.addEventListener('input', function () {
          codeInput.dataset.stockCode = codeInput.value;
          invalidateTeacherPreview();
        });
        row.appendChild(codeInput);
      }

      const resampleBtn = document.createElement('button');
      resampleBtn.type = 'button';
      resampleBtn.className = 'cr-btn';
      resampleBtn.textContent = '重抽本组';
      resampleBtn.addEventListener('click', function () {
        sampleTeacherSelection(idx, false);
      });
      row.appendChild(resampleBtn);

      wrap.appendChild(row);
    }
    renderTeacherCompanyNames();
  }

  function syncTeacherModeUi() {
    const modeEl = $('teacher-new-mode');
    const realBox = $('teacher-real-config');
    const variantEl = $('teacher-demo-variant');
    const seedEl = $('teacher-demo-seed');
    const isReal = modeEl && modeEl.value === 'real';
    if (realBox) realBox.hidden = !isReal;
    if (variantEl) variantEl.hidden = isReal;
    if (seedEl) seedEl.hidden = isReal || !variantEl || variantEl.value !== 'random';
  }

  function syncTeacherYearRange() {
    const syEl = $('teacher-start-year');
    const lbl = $('teacher-year-range');
    if (!syEl || !lbl) return;
    const sy = Math.trunc(Number(syEl.value || 2011));
    lbl.textContent = '（' + sy + '–' + (sy + 14) + ' 年，共 15 轮）';
  }

  function readTeacherCreateInputs() {
    const startYear = Math.trunc(Number(($('teacher-start-year') && $('teacher-start-year').value) || 2011));
    const industries = [];
    const wrap = $('teacher-industry-rows');
    if (wrap) {
      Array.from(wrap.children).forEach(function (row) {
        const nameEl = row.querySelector('.teacher-ind-name');
        const codeEls = row.querySelectorAll('.teacher-ind-code');
        const industryName = nameEl ? nameEl.value.trim() : '';
        const codes = Array.from(codeEls).map(function (el) { return (el.dataset.stockCode || '').trim().toUpperCase(); }).filter(Boolean);
        industries.push({
          industryNodeId: row.dataset.industryNodeId || null,
          industryName: industryName,
          codes: codes,
        });
      });
    }
    return { startYear: startYear, industries: industries };
  }

  function applySampledGroupsToRows(groups) {
    const wrap = $('teacher-industry-rows');
    if (!wrap || !Array.isArray(groups)) return;
    Array.from(wrap.children).forEach(function (row, idx) {
      const g = groups[idx];
      if (!g) return;
      row.dataset.industryNodeId = g.industryNodeId || '';
      const sel = row.querySelector('.teacher-ind-select');
      if (sel && !sel.hidden && g.industryNodeId) {
        sel.value = String(g.industryNodeId);
      }
      const nameEl = row.querySelector('.teacher-ind-name');
      if (nameEl) nameEl.value = g.industryName || '';
      const codeEls = row.querySelectorAll('.teacher-ind-code');
      codeEls.forEach(function (input, j) { input.dataset.stockCode = (g.codes || [])[j] || ''; });
    });
    renderTeacherCompanyNames();
    invalidateTeacherPreview();
  }

  function renderIndustryDropdowns(industries) {
    const wrap = $('teacher-industry-rows');
    if (!wrap) return;
    Array.from(wrap.children).forEach(function (row) {
      const sel = row.querySelector('.teacher-ind-select');
      if (!sel) return;
      sel.innerHTML = '<option value="">-- 选择 SW2021 一级行业 --</option>';
      (industries || []).forEach(function (ind) {
        const opt = document.createElement('option');
        opt.value = ind.industryNodeId;
        opt.dataset.name = ind.industryName;
        let suffix = '（合格 ' + ind.qualifiedCount + ' 只）';
        if (ind.status === 'verifying') {
          suffix = '（校验中 ' + ind.verifiedCount + '/' + ind.coarseCount + '）';
        } else if (ind.status === 'pending_backfill') {
          suffix = '（待补齐：可用 ' + ind.qualifiedCount + ' / 候选 ' + ind.coarseCount + ' 只）';
        } else if (ind.status === 'insufficient') {
          suffix = '（候选不足 ' + ind.coarseCount + ' 只）';
        } else if (ind.longSuspensionCount > 0 && ind.cleanCount < 3) {
          suffix = '（合格 ' + ind.qualifiedCount + ' 只，含长停牌衔接）';
        }
        opt.textContent = ind.industryName + suffix;
        opt.disabled = !ind.enabled;
        sel.appendChild(opt);
      });
      sel.hidden = !industries || industries.length === 0;
    });
  }

  function creationIndustryDetails(industries) {
    return (industries || []).slice().sort(function (a, b) {
      return (Number(b.qualifiedCount) || 0) - (Number(a.qualifiedCount) || 0) ||
        (Number(b.verifiedCount) || 0) - (Number(a.verifiedCount) || 0) ||
        String(a.industryName || '').localeCompare(String(b.industryName || ''), 'zh-CN');
    }).slice(0, 8).map(function (ind) {
      var parts = ['合格 ' + (Number(ind.qualifiedCount) || 0)];
      if (ind.verifiedCount != null) parts.push('已核验 ' + Number(ind.verifiedCount || 0));
      if (ind.coarseCount != null) parts.push('候选 ' + Number(ind.coarseCount || 0));
      return ind.industryName + '（' + parts.join(' / ') + '）';
    }).join('、');
  }

  // 反馈 #119：0 个合格行业必须说清是「核验未完成」还是「历史数据缺失」，
  // 并列出可替代的已通过窗口，不能只用「候选不足」让用户反复猜。
  function creationInsufficientText(res, enabledCount) {
    var blockers = (res.windowStatus && res.windowStatus.blockers) || ['合格 SW2021 一级行业不足 4 个'];
    var details = creationIndustryDetails(res.industries);
    var verification = res.verification || {};
    var extra = [];
    if (verification.timedOut) {
      extra.push('本次核验在时限内完成（已核验 ' + Number(verification.verifiedCount || 0) + '/' +
        Number(verification.candidateCount || 0) + ' 只候选），可再次点击继续核验');
    }
    var reasons = Array.isArray(verification.rejectionSummary) ? verification.rejectionSummary : [];
    if (reasons.length) {
      extra.push('主要未通过原因：' + reasons.slice(0, 3).map(function (item) {
        return item.reason + '（' + Number(item.count || 0) + ' 只）';
      }).join('、'));
    }
    var wins = (res.availableWindows || [])
      .filter(function (w) { return Number(w.startYear) !== Number(res.selectedStartYear); })
      .map(function (w) { return w.startYear + '–' + w.endYear; });
    if (wins.length) extra.push('已有可用历史窗口：' + wins.join('、') + '，可重选年份');
    return '当前窗口候选不足（可用一级行业 ' + enabledCount + '/4）：' + blockers.join('；') +
      (details ? ' ｜ 行业核验：' + details : '') +
      (extra.length ? '。' + extra.join('；') : '') + '（也可切换为演示场次）';
  }

  async function loadTeacherCreationOptions(pickRandomYear, autoSample) {
    const statusEl = $('teacher-window-status');
    $('teacher-create-error').textContent = '';
    if (statusEl) statusEl.textContent = '正在读取已就绪的历史窗口…';
    const reqSeq = ++teacherOptionsState.optionsReqSeq;
    try {
      const sy = pickRandomYear ? null : Math.trunc(Number(($('teacher-start-year') && $('teacher-start-year').value) || 2011));
      let res = await api.adminCreationOptions(sy);
      if (reqSeq !== teacherOptionsState.optionsReqSeq) return; // 忽略迟到响应
      teacherOptionsState.availableWindows = res.availableWindows || [];

      if (pickRandomYear && teacherOptionsState.availableWindows.length > 0) {
        const randIdx = Math.floor(Math.random() * teacherOptionsState.availableWindows.length);
        const picked = teacherOptionsState.availableWindows[randIdx];
        if ($('teacher-start-year')) $('teacher-start-year').value = String(picked.startYear);
        syncTeacherYearRange();
        if (Number(picked.startYear) !== Number(res.selectedStartYear)) {
          res = await api.adminCreationOptions(picked.startYear);
          if (reqSeq !== teacherOptionsState.optionsReqSeq) return;
          teacherOptionsState.availableWindows = res.availableWindows || teacherOptionsState.availableWindows;
        }
      } else if (res.selectedStartYear && $('teacher-start-year')) {
        const currentInputYear = Math.trunc(Number($('teacher-start-year').value || 2011));
        if (sy == null || currentInputYear === sy) {
          $('teacher-start-year').value = String(res.selectedStartYear);
          syncTeacherYearRange();
        } else {
          return; // 用户在请求期间已手动修改年份，丢弃旧响应
        }
      }

      teacherOptionsState.industries = res.industries || [];
      renderIndustryDropdowns(teacherOptionsState.industries);
      const enabledCount = teacherOptionsState.industries.filter(function (i) { return i.enabled; }).length;
      const sufficient = enabledCount >= 4 && (!res.windowStatus || res.windowStatus.pass !== false);
      setTeacherRealCreateEnabled(sufficient && !autoSample);

      if (statusEl) {
        if (!sufficient) {
          statusEl.innerHTML = '';
          const banner = document.createElement('div');
          banner.className = 'notice-banner';
          banner.textContent = creationInsufficientText(res, enabledCount);
          statusEl.appendChild(banner);
        } else {
          const wins = teacherOptionsState.availableWindows.map(function (w) { return w.startYear + '–' + w.endYear; }).join('、');
          statusEl.textContent = (res.onlyOneWindowNote ? (res.onlyOneWindowNote + ' ') : '') +
            '可用窗口：' + wins + ' ｜ 当前窗口合格一级行业：' + enabledCount + ' 个';
        }
      }
      if (autoSample && sufficient) {
        await sampleTeacherSelection(null, false);
      }
    } catch (e) {
      if (reqSeq !== teacherOptionsState.optionsReqSeq) return;
      if (statusEl) statusEl.textContent = '';
      $('teacher-create-error').textContent = '加载可用窗口失败：' + e.message;
    }
  }

  async function pickRandomAvailableYear() {
    invalidateTeacherPreview();
    await loadTeacherCreationOptions(true, true);
  }

  async function sampleTeacherSelection(targetGroupIndex, excludeCurrent) {
    const inputs = readTeacherCreateInputs();
    if (teacherOptionsState.sampling && teacherOptionsState.samplingYear === inputs.startYear) return;
    $('teacher-create-error').textContent = '';
    const statusEl = $('teacher-window-status');
    const nextBtn = $('btn-teacher-sample-next');
    const reqSeq = ++teacherOptionsState.sampleReqSeq;
    const reqYear = inputs.startYear;
    const hasExisting = inputs.industries.some(function (g) { return g.codes && g.codes.length > 0; });
    const excludeComboKey = (excludeCurrent && hasExisting)
      ? inputs.industries.map(function (g) {
        return (g.industryNodeId || g.industryName) + ':' + g.codes.slice().sort().join(',');
      }).sort().join('|')
      : null;
    teacherOptionsState.sampling = true;
    teacherOptionsState.samplingYear = reqYear;
    teacherOptionsState.samplingRequest = reqSeq;
    syncTeacherCreationButtons();
    if (nextBtn) { nextBtn.disabled = true; nextBtn.textContent = '正在生成…'; }
    if (statusEl) statusEl.textContent = '正在随机生成 4 个一级行业及 12 只股票...';
    try {
      const res = await api.adminSample({
        startYear: reqYear,
        lockedGroups: inputs.industries,
        targetGroupIndex: targetGroupIndex,
        excludeComboKey: excludeComboKey,
        expectedDataVersion: teacherOptionsState.sampledDataVersion,
      });
      const currentYear = Math.trunc(Number(($('teacher-start-year') && $('teacher-start-year').value) || 2011));
      if (reqSeq !== teacherOptionsState.sampleReqSeq || currentYear !== reqYear) return; // 忽略过期或切年份后的迟到响应
      if (Array.isArray(res.industries) && res.industries.length) {
        teacherOptionsState.industries = res.industries;
        renderIndustryDropdowns(teacherOptionsState.industries);
      }
      teacherOptionsState.sampledDataVersion = res.dataVersion;
      applySampledGroupsToRows(res.groups);
      setTeacherRealCreateEnabled(true);
      if (statusEl) {
        const enabledCount = (teacherOptionsState.industries || []).filter(function (i) { return i.enabled; }).length;
        const baseText = '已抽取 4 个一级行业、共 12 只可用股票' + (enabledCount ? '（当前窗口合格一级行业 ' + enabledCount + ' 个）' : '');
        statusEl.textContent = (res.notes && res.notes.length) ? (baseText + ' ｜ ' + res.notes.join('；')) : baseText;
      }
    } catch (e) {
      const currentYear = Math.trunc(Number(($('teacher-start-year') && $('teacher-start-year').value) || 2011));
      if (reqSeq !== teacherOptionsState.sampleReqSeq || currentYear !== reqYear) return; // 忽略过期或切年份后的迟到失败
      if (statusEl) statusEl.textContent = '';
      setTeacherRealCreateEnabled(false);
      $('teacher-create-error').textContent = '抽样失败：' + e.message;
    } finally {
      if (teacherOptionsState.samplingRequest === reqSeq) {
        teacherOptionsState.sampling = false;
        teacherOptionsState.samplingYear = null;
        teacherOptionsState.samplingRequest = null;
        syncTeacherCreationButtons();
        if (nextBtn) { nextBtn.disabled = false; nextBtn.textContent = '换一批'; }
      }
    }
  }

  async function renderTeacherPreviewPlan(previewId) {
    $('view-preview-plan').hidden = false;
    const status = $('teacher-plan-status');
    try {
      const plan = await api.adminPreviewPlan(previewId);
      const points = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
      const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2, signDisplay: 'exceptZero' });
      const fmtRet = function (v) {
        if (!Number.isFinite(v)) return '<span class="teacher-plan-muted">—</span>';
        const cls = v > 0 ? 'teacher-plan-up' : (v < 0 ? 'teacher-plan-down' : 'teacher-plan-flat');
        return '<span class="' + cls + '">' + escapeText(percent.format(v)) + '</span>';
      };
      $('teacher-plan-title').textContent = plan.title + ' · 建场预览';
      $('teacher-plan-rows').innerHTML = plan.rounds.map(function (round) {
        const label = '第 ' + round.roundNo + ' 轮' + (round.year ? '（' + round.year + ' 年）' : '');
        const pePbHtml = '<div class="teacher-plan-metric"><span>PE ' + escapeText(round.marketPeDisplay || '—') +
          '</span><span>PB ' + escapeText(round.marketPbDisplay || '—') + '</span></div>';
        const indexHtml = '<div class="teacher-plan-metric"><span>' + escapeText(points.format(round.indexOpenLevel)) +
          ' → ' + escapeText(points.format(round.indexEndLevel)) + '</span><span>' + fmtRet(round.indexReturn) +
          (round.indexAvailable ? ' <em class="teacher-plan-tag">可投</em>' : ' <em class="teacher-plan-muted">跟踪</em>') + '</span></div>';
        const stocks = Array.isArray(round.stocks) ? round.stocks : [];
        const stocksHtml = stocks.length
          ? '<div class="teacher-plan-chips">' + stocks.map(function (s) {
              return '<span class="teacher-plan-chip">' + escapeText(s.name) + ' ' + fmtRet(s.returnPct) + '</span>';
            }).join('') + '</div>'
          : '<span class="teacher-plan-muted">—</span>';
        const indexFunds = Array.isArray(round.indexFunds) ? round.indexFunds : [];
        const indexFundsHtml = indexFunds.length
          ? '<div class="teacher-plan-chips">' + indexFunds.map(function (item) {
              return '<span class="teacher-plan-chip">' + escapeText(item.name) + ' ' + fmtRet(item.returnPct) + '</span>';
            }).join('') + '</div>'
          : '<span class="teacher-plan-muted">第 8 轮开放</span>';
        const cbs = Array.isArray(round.convertibleBonds) ? round.convertibleBonds : [];
        const cbsHtml = cbs.length
          ? '<div class="teacher-plan-chips">' + cbs.map(function (cb) {
              const priceText = (Number.isFinite(cb.openPrice) ? points.format(cb.openPrice) : '—') +
                '→' + (Number.isFinite(cb.endPrice) ? points.format(cb.endPrice) : '—');
              return '<span class="teacher-plan-chip">' + escapeText(cb.name) + ' ' + escapeText(priceText) + ' ' + fmtRet(cb.returnPct) + '</span>';
            }).join('') + '</div>'
          : '<span class="teacher-plan-muted">第 11 轮开放</span>';
        return '<tr><th scope="row">' + escapeText(label) + '</th>' +
          '<td class="teacher-plan-compact">' + pePbHtml + '</td>' +
          '<td class="teacher-plan-compact">' + indexHtml + '</td>' +
          '<td class="teacher-plan-assets">' + stocksHtml + '</td>' +
          '<td class="teacher-plan-assets teacher-plan-narrow">' + indexFundsHtml + '</td>' +
          '<td class="teacher-plan-assets teacher-plan-narrow">' + cbsHtml + '</td></tr>';
      }).join('');
      $('teacher-plan-table').hidden = false;
      status.hidden = true;
    } catch (error) {
      status.textContent = '无法读取建场预览：' + error.message;
    }
  }

  function renderPreviewBox(res) {
    const box = $('teacher-preview-result');
    if (!box) return;
    box.textContent = '';
    const banner = document.createElement('div');
    banner.className = 'notice-banner';
    if (!res.pass) {
      banner.textContent = '预览未通过：' + (res.blockers || []).join('；');
      box.appendChild(banner);
      return;
    }
    const extra = res.mode === 'demo'
      ? (' ｜ 演示剧本：' + (res.demoVariant === 'random' ? ('随机种子 ' + res.demoSeed) : '固定教学剧本'))
      : (' ｜ 分类基准：' + (res.taxonomy || 'SW2021') + ' ｜ ' + (res.survivorBiasNotice || ''));
    const resumptionHints = [];
    if (res.mode === 'real' && res.precheck && Array.isArray(res.precheck.stockReports)) {
      res.precheck.stockReports.forEach(function (sr) {
        const r1 = (sr.years || [])[0];
        if (r1 && r1.returnBasis === 'from_resumption_date') {
          resumptionHints.push((res.blindMode ? window.classroomCompanyName(teacherOptionsState.blindAliasSeed, sr.industryName, sr.aliasIndex) : (sr.stockName || sr.canonicalCode)) + '首轮从复牌日起算（取价日 ' + r1.startAdopted + '，估值日 ' + r1.valAdopted + '）');
        }
      });
    }
    const resumptionText = resumptionHints.length ? (' ｜ ' + resumptionHints.join('；')) : '';
    banner.textContent = '预览就绪（有效期至 ' + new Date(res.expiresAt).toLocaleTimeString() + '）：' +
      res.startYear + '–' + res.endYear + extra + resumptionText;
    box.appendChild(banner);
    const link = document.createElement('a');
    link.href = '/classroom.html?preview=' + encodeURIComponent(res.previewId);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = '在新标签页查看 15 轮规划';
    box.appendChild(link);
  }

  async function loadTeacherPreview() {
    const reqSeq = ++teacherOptionsState.previewReqSeq;
    const inputs = readTeacherCreateInputs();
    const mode = $('teacher-new-mode').value;
    const payload = {
      title: $('teacher-new-title').value.trim(),
      mode: mode,
      blindMode: $('teacher-new-blind').checked,
      blindAliasSeed: teacherOptionsState.blindAliasSeed,
      startYear: inputs.startYear,
      demoVariant: $('teacher-demo-variant').value,
      demoSeed: $('teacher-demo-seed').value.trim() || null,
    };
    if (mode === 'real') payload.industries = inputs.industries;
    teacherOptionsState.activePreview = null;
    teacherOptionsState.confirmRequestId = null;
    syncTeacherCreationButtons();
    $('teacher-preview-result').textContent = '';
    showTeacherCreationStatus('正在核验建场配置…', true);

    let preview;
    try {
      preview = await api.adminPreview(payload);
    } catch (error) {
      if (reqSeq !== teacherOptionsState.previewReqSeq) return null;
      throw error;
    }
    if (reqSeq !== teacherOptionsState.previewReqSeq) return null;
    renderPreviewBox(preview);
    if (!preview.pass || !preview.previewId) {
      showTeacherCreationStatus('预览未通过，请查看下方原因。');
      return null;
    }
    teacherOptionsState.activePreview = preview;
    teacherOptionsState.confirmRequestId = makeConfirmRequestId();
    syncTeacherCreationButtons();
    showTeacherCreationStatus('预览就绪，可以确认创建场次。');
    return preview;
  }

  async function submitTeacherPreview(preview) {
    showTeacherCreationStatus('核验完成，正在创建场次…', true);
    const res = await api.adminConfirm({
      previewId: preview.previewId,
      confirmRequestId: teacherOptionsState.confirmRequestId,
    });
    if (!res.ok) {
      if (res.status === 409 && res.data && res.data.newPreview) {
        const refreshed = res.data.newPreview;
        teacherOptionsState.activePreview = refreshed.pass ? refreshed : null;
        teacherOptionsState.confirmRequestId = refreshed.pass ? makeConfirmRequestId() : null;
        syncTeacherCreationButtons();
        renderPreviewBox(refreshed);
        showTeacherCreationStatus(refreshed.pass ? '数据已更新，请确认新预览。' : '更新后的数据未通过预览。');
        return;
      }
      throw new Error((res.data && res.data.error) || '确认建场失败');
    }
    invalidateTeacherPreview();
    teacherOptionsState.blindAliasSeed = makeConfirmRequestId();
    renderTeacherCompanyNames();
    state.teacherClassroomId = res.data.classroom.classroomId;
    showTeacherCreationStatus('场次已创建。');
    await loadTeacherConsole();
    renderTabs();
  }

  async function runTeacherCreation(action) {
    if (teacherOptionsState.action || teacherOptionsState.sampling) return;
    teacherOptionsState.action = action;
    syncTeacherCreationButtons();
    $('teacher-create-error').textContent = '';
    const controls = action === 'preview' ? [] : Array.from(
      $('teacher-new-title').closest('.classroom-card')
        .querySelectorAll('input:not(:disabled), select:not(:disabled), #btn-teacher-sample-next:not(:disabled), #btn-teacher-precheck:not(:disabled), .teacher-industry-row button:not(:disabled)')
    );
    controls.forEach(function (control) { control.disabled = true; });
    try {
      const preview = action === 'preview' || (action === 'create' && !teacherOptionsState.activePreview)
        ? await loadTeacherPreview()
        : teacherOptionsState.activePreview;
      if (action !== 'preview' && preview) await submitTeacherPreview(preview);
    } catch (error) {
      showTeacherCreationStatus('');
      $('teacher-create-error').textContent = (action === 'preview' ? '预览失败：' : '创建失败：') + error.message;
    } finally {
      controls.forEach(function (control) { control.disabled = false; });
      teacherOptionsState.action = null;
      syncTeacherCreationButtons();
    }
  }

  function previewClassroomFromTeacher() {
    return runTeacherCreation('preview');
  }

  function confirmClassroomFromPreview() {
    return runTeacherCreation('confirm');
  }

  async function runTeacherPrecheck() {
    const resBox = $('teacher-precheck-result');
    $('teacher-create-error').textContent = '';
    resBox.textContent = '正在执行 15 年数据只读预检...';
    try {
      const inputs = readTeacherCreateInputs();
      const seq = teacherOptionsState.previewReqSeq;
      const res = await api.adminPrecheck({ startYear: inputs.startYear, industries: inputs.industries });
      if (seq !== teacherOptionsState.previewReqSeq) return;
      const blind = $('teacher-new-blind').checked;
      const names = new Map();
      if (blind) {
        inputs.industries.forEach(function (group, groupIndex) {
          group.codes.forEach(function (code, stockIndex) {
            names.set(code, window.classroomCompanyName(teacherOptionsState.blindAliasSeed, group.industryName, groupIndex * 3 + stockIndex));
          });
        });
      }
      function displayPrecheckText(text) {
        let display = String(text || '');
        if (blind) (res.stockReports || []).forEach(function (stock) {
          const name = names.get(stock.canonicalCode) || '虚构公司';
          if (stock.stockName) display = display.replaceAll(stock.stockName, name);
          if (stock.canonicalCode) display = display.replaceAll(stock.canonicalCode, name);
        });
        return display;
      }
      resBox.textContent = '';

      const summary = document.createElement('div');
      summary.className = 'notice-banner';
      summary.textContent = (res.pass ? '预检通过：可用于创建真实场次。' : ('预检未通过：' + displayPrecheckText((res.blockers || []).join('；')))) +
        ' ｜ 国债财富净值：' + (res.bondCheck && res.bondCheck.wealthCovered ? '已覆盖' : '未覆盖') +
        ' ｜ 转债校准样本：' + (res.cbCalibration ? res.cbCalibration.sampleCount : 0) + ' 条';
      resBox.appendChild(summary);

      const tblWrap = document.createElement('div');
      tblWrap.className = 'classroom-table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'classroom-table';
      tbl.innerHTML = '<thead><tr><th>行业</th><th>代码</th><th>名称</th><th>预检状态</th><th>说明</th></tr></thead>';
      const tb = document.createElement('tbody');
      (res.stockReports || []).forEach(function (sr) {
        const tr = document.createElement('tr');
        const td1 = document.createElement('td'); td1.textContent = sr.industryName;
        const td2 = document.createElement('td'); td2.textContent = blind ? '—' : sr.canonicalCode;
        const td3 = document.createElement('td'); td3.textContent = blind ? (names.get(sr.canonicalCode) || '虚构公司') : (sr.stockName || '—');
        const td4 = document.createElement('td');
        const badge = document.createElement('span');
        const badgeCls = sr.status === 'yellow_long_suspension' ? 'yellow' : sr.status;
        badge.className = 'precheck-badge ' + badgeCls;
        badge.textContent = sr.status === 'green'
          ? '正常'
          : (sr.status === 'yellow_long_suspension' ? '长停牌衔接' : (sr.status === 'yellow' ? '停牌顺延' : '不可用'));
        td4.appendChild(badge);
        const td5 = document.createElement('td');
        const firstBad = (sr.years || []).find(function (y) { return y.status === 'red'; });
        const longSuspYears = (sr.years || []).filter(function (y) { return y.status === 'yellow_long_suspension'; });
        const shortSuspYears = (sr.years || []).filter(function (y) { return y.status === 'yellow'; });
        const fromResumption = (sr.years || []).find(function (y) { return y.returnBasis === 'from_resumption_date'; });
        const detailParts = [];
        if (fromResumption) {
          detailParts.push(fromResumption.year + ' 年从复牌日起算（取价日 ' + fromResumption.startAdopted + '，估值日 ' + fromResumption.valAdopted + '）');
        }
        if (longSuspYears.length) {
          detailParts.push('含 ' + longSuspYears.length + ' 年跨年长停牌锁仓衔接');
        }
        if (shortSuspYears.length) {
          detailParts.push('含 ' + shortSuspYears.length + ' 年短停牌顺延');
        }
        td5.textContent = displayPrecheckText(sr.reason || (firstBad ? firstBad.reason : (detailParts.length ? detailParts.join('；') : '15 年完整覆盖')));
        tr.appendChild(td1); tr.appendChild(td2); tr.appendChild(td3); tr.appendChild(td4); tr.appendChild(td5);
        tb.appendChild(tr);
      });
      tbl.appendChild(tb);
      tblWrap.appendChild(tbl);
      resBox.appendChild(tblWrap);
    } catch (e) {
      resBox.textContent = '';
      $('teacher-create-error').textContent = '预检失败：' + e.message;
    }
  }

  function createClassroomFromTeacher() {
    return runTeacherCreation('create');
  }

  async function loadTeacherDetail(opts) {
    const targetId = Number(state.teacherClassroomId);
    if (!targetId) return;
    const reqSeq = ++state.teacherDetailSeq;
    const preserveScroll = Boolean(opts && opts.preserveScroll);
    const scrollPos = preserveScroll ? captureScrollPosition() : null;
    const panel = $('teacher-active-panel');
    // 切换到另一场次或首次打开时才清空面板；轮次切换、锁单、实时刷新保持现有 DOM，
    // 避免面板高度瞬间归零导致整页滚动位置被浏览器钳回顶部（#98）。
    const hadContent = Boolean(state.teacherData) && Boolean(panel) && !panel.hidden;
    if (!hadContent) {
      state.teacherData = null;
      if (panel) panel.hidden = true;
    }
    if (!(opts && opts.skipConnectSse)) connectTeacherSse(targetId);
    try {
      const d = await api.adminGetState(targetId);
      if (reqSeq !== state.teacherDetailSeq || Number(state.teacherClassroomId) !== targetId) return;
      state.teacherData = d;
      if (panel) panel.hidden = false;

      const c = d.classroom;
      const r = d.round;
      const ctrl = $('teacher-control-card');
      ctrl.textContent = '';
      const h = document.createElement('h3');
      h.textContent = c.title + '（' + c.classroomCode + ' · 第 ' + r.roundNo + '/' + c.totalRounds + ' 轮 · ' + r.calendarYear + ' 年 · 状态：' + formatRoundStatus(r.status) + '）';
      ctrl.appendChild(h);

      const countsP = document.createElement('p');
      countsP.textContent = '参课 ' + d.counts.totalMembers + ' 人 ｜ 当轮参排 ' + d.counts.eligibleCount + ' 人 ｜ 已提交 ' + d.counts.submittedCount + ' 人 / 未提交 ' + d.counts.unsubmittedCount + ' 人';
      ctrl.appendChild(countsP);

      const btns = document.createElement('div');
      btns.className = 'classroom-btn-group';
      if (c.status === 'completed') {
        const closedBadge = document.createElement('span');
        closedBadge.className = 'cr-badge';
        closedBadge.textContent = '本场次已关闭/已结课';
        btns.appendChild(closedBadge);
      } else {
        if (r.status === 'pending') {
          const bOpen = makeActionBtn('开放第 1 轮配置', 'cr-btn cr-btn-primary', async function () {
            await api.adminOpenRound(c.classroomId, 1, c.stateVersion);
            await loadTeacherDetail({ preserveScroll: true });
          });
          btns.appendChild(bOpen);
        }
        if (r.status === 'configuring') {
          const bLock = makeActionBtn('锁单', 'cr-btn cr-btn-danger', async function () {
            if (!await confirmDialog('确认锁单？当前已提交 ' + d.counts.submittedCount + ' 人 / 未提交 ' + d.counts.unsubmittedCount + ' 人。', {
              title: '确认锁单', confirmText: '确认锁单', danger: true,
            })) return;
            await api.adminLockRound(c.classroomId, r.roundNo, c.stateVersion);
            await loadTeacherDetail({ preserveScroll: true });
          });
          btns.appendChild(bLock);
        }
        if (r.status === 'locked') {
          const bUnlock = makeActionBtn('解锁回到配置中', 'cr-btn', async function () {
            await api.adminUnlockRound(c.classroomId, r.roundNo, c.stateVersion);
            await loadTeacherDetail({ preserveScroll: true });
          });
          const bReveal = makeActionBtn('揭晓并结算本轮', 'cr-btn cr-btn-success', async function () {
            await api.adminRevealRound(c.classroomId, r.roundNo, c.stateVersion);
            await loadTeacherDetail({ preserveScroll: true });
          });
          btns.appendChild(bUnlock);
          btns.appendChild(bReveal);
        }
        if (r.status === 'revealed' && r.roundNo < c.totalRounds) {
          const bNext = makeActionBtn('进入第 ' + (r.roundNo + 1) + ' 轮', 'cr-btn cr-btn-primary', async function () {
            await api.adminOpenRound(c.classroomId, r.roundNo + 1, c.stateVersion);
            await loadTeacherDetail({ preserveScroll: true });
          });
          btns.appendChild(bNext);
        }
      }
      if (c.blindMode && !c.identityRevealed) {
        const bId = makeActionBtn('揭示真实年份与股票名称', 'cr-btn', async function () {
          if (!await confirmDialog('确认向全体学员揭示真实年份与公司名称？（未来轮次收益仍保持保密）', {
            title: '揭示真实信息', confirmText: '确认揭示',
          })) return;
          await api.adminRevealIdentity(c.classroomId);
          await loadTeacherDetail({ preserveScroll: true });
        });
        btns.appendChild(bId);
      }
      const bProj = makeActionBtn('打开投屏视图', 'cr-btn', function () {
        switchTab('projector');
      });
      btns.appendChild(bProj);
      ctrl.appendChild(btns);

      // 二维码卡片
      const qrCard = $('teacher-qr-card');
      qrCard.textContent = '';
      const qh = document.createElement('h3'); qh.textContent = '入场二维码';
      qrCard.appendChild(qh);
      const qBox = document.createElement('div'); qBox.className = 'qr-box';
      if (d.qrDataUrl) {
        const img = document.createElement('img');
        img.src = d.qrDataUrl;
        img.alt = '课堂入场二维码';
        qBox.appendChild(img);
      }
      const urlP = document.createElement('div');
      urlP.textContent = '扫码链接：' + d.joinUrl;
      qBox.appendChild(urlP);
      qrCard.appendChild(qBox);

      // 学员名单与昵称管理
      const pCard = $('teacher-participants-card');
      pCard.textContent = '';
      const ph = document.createElement('h3'); ph.textContent = '参课名单与提交状态';
      pCard.appendChild(ph);
      d.participants.forEach(function (p) {
        const row = document.createElement('div');
        row.className = 'classroom-btn-group';
        row.style.marginBottom = '6px';
        const txt = document.createElement('span');
        txt.textContent = p.displayNickname + '（状态：' + formatSubmitStatus(p.submitStatus) + '）';
        const maskBtn = makeActionBtn(p.isNicknameMasked ? '恢复原昵称' : '屏蔽昵称', 'cr-btn', async function () {
          const nextNick = p.isNicknameMasked ? p.classroomNickname : ('学员#' + p.memberId);
          await api.adminUpdateNickname(c.classroomId, p.memberId, nextNick, !p.isNicknameMasked);
          await loadTeacherDetail({ preserveScroll: true });
        });
        row.appendChild(txt);
        row.appendChild(maskBtn);
        pCard.appendChild(row);
      });

      // 教师真实行情表
      const mCard = $('teacher-market-card');
      mCard.textContent = '';
      const mh = document.createElement('h3'); mh.textContent = '教师行情明细（已隐藏真实代码）';
      mCard.appendChild(mh);
      const mWrap = document.createElement('div'); mWrap.className = 'classroom-table-wrap';
      const mTbl = document.createElement('table'); mTbl.className = 'classroom-table';
      mTbl.innerHTML = '<thead><tr><th>行业</th><th>代号</th><th>真实名称</th><th>PE</th><th>PB</th><th>当轮涨跌</th></tr></thead>';
      const mTb = document.createElement('tbody');
      r.assets.forEach(function (a) {
        const tr = document.createElement('tr');
        [a.industryName, a.alias, a.stockName || '—', a.peDisplay, a.pbDisplay, P.formatReturnPct(a.returnRate)].forEach(function (v, idx) {
          const td = document.createElement('td');
          td.textContent = escapeText(v);
          if (idx === 5 && typeof a.returnRate === 'number') {
            if (a.returnRate > 0) td.className = 'ret-pos';
            else if (a.returnRate < 0) td.className = 'ret-neg';
          }
          tr.appendChild(td);
        });
        mTb.appendChild(tr);
      });
      mTbl.appendChild(mTb); mWrap.appendChild(mTbl); mCard.appendChild(mWrap);

      // 排行榜：展示全部已揭晓轮次的历史榜单矩阵（表头：昵称、第一轮、第二轮……）
      const rCard = $('teacher-ranking-card');
      rCard.textContent = '';
      const historyRounds = (d.roundHistoryLeaderboards && d.roundHistoryLeaderboards.length)
        ? d.roundHistoryLeaderboards
        : ((d.settlements && d.settlements.length) ? [{ roundNo: r.roundNo, settlements: d.settlements }] : []);
      if (historyRounds.length) {
        const rh = document.createElement('h3');
        rh.textContent = '各轮榜单（历史累计）';
        rCard.appendChild(rh);

        const cnNums = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
        function formatRoundColumnLabel(n) {
          const num = Number(n);
          if (num >= 1 && num <= 10) return '第' + cnNums[num] + '轮';
          if (num > 10 && num < 20) return '第十' + cnNums[num - 10] + '轮';
          return '第' + num + '轮';
        }

        const memberMap = new Map();
        const latestRound = historyRounds[historyRounds.length - 1];
        (latestRound.settlements || []).forEach(function (s) {
          memberMap.set(s.memberId, { memberId: s.memberId, displayNickname: s.displayNickname, rounds: new Map() });
        });
        historyRounds.forEach(function (hr) {
          (hr.settlements || []).forEach(function (s) {
            if (!memberMap.has(s.memberId)) {
              memberMap.set(s.memberId, { memberId: s.memberId, displayNickname: s.displayNickname, rounds: new Map() });
            }
            memberMap.get(s.memberId).rounds.set(hr.roundNo, s);
          });
        });

        const wrap = document.createElement('div');
        wrap.className = 'classroom-table-wrap';
        const tbl = document.createElement('table');
        tbl.className = 'classroom-table';
        const thead = document.createElement('thead');
        const htr = document.createElement('tr');
        const thName = document.createElement('th');
        thName.textContent = '昵称';
        htr.appendChild(thName);
        historyRounds.forEach(function (hr) {
          const th = document.createElement('th');
          th.textContent = formatRoundColumnLabel(hr.roundNo);
          htr.appendChild(th);
        });
        thead.appendChild(htr);
        tbl.appendChild(thead);

        const tb = document.createElement('tbody');
        memberMap.forEach(function (m) {
          const tr = document.createElement('tr');
          const tdName = document.createElement('td');
          tdName.textContent = m.displayNickname;
          tr.appendChild(tdName);
          historyRounds.forEach(function (hr) {
            const td = document.createElement('td');
            const s = m.rounds.get(hr.roundNo);
            if (!s) {
              td.textContent = '—';
            } else {
              const rankText = s.isOfficialRanked ? ('第 ' + s.officialRank + ' 名') : ('补录第 ' + s.referenceRank + ' 名');
              td.textContent = rankText + ' · ' + P.centsToWanDisplay(s.endingTotalCents) + '万（' + P.centsToWanDisplay(s.roundPnlCents) + '万）';
            }
            tr.appendChild(td);
          });
          tb.appendChild(tr);
        });
        tbl.appendChild(tb);
        wrap.appendChild(tbl);
        rCard.appendChild(wrap);
      }
    } catch (e) {
      if (reqSeq !== state.teacherDetailSeq || Number(state.teacherClassroomId) !== targetId) return;
      if (!(opts && opts.skipConnectSse && (Number(e && e.status) === 401 || Number(e && e.status) === 403 || Number(e && e.status) === 404))) {
        showBanner('加载场次详情失败：' + e.message);
      }
      if (opts && opts.throwOnError) throw e;
    } finally {
      // 过期请求（切换场次或同场次被更新请求取代）不得恢复旧滚动位置：
      // 否则会把用户已经滚到的新位置强行拉回旧场次的坐标（F-02）。
      if (reqSeq === state.teacherDetailSeq && Number(state.teacherClassroomId) === targetId) {
        restoreScrollPosition(scrollPos);
      }
    }
  }

  async function loadProjectorView() {
    if (!state.teacherClassroomId) return;
    const container = $('projector-content');
    container.textContent = '加载投屏视图中...';
    try {
      const d = await api.adminGetProjector(state.teacherClassroomId, state.projectorRoundNo);
      container.textContent = '';
      const h = document.createElement('h2');
      h.textContent = d.classroom.title + ' · 第 ' + d.round.roundNo + ' 轮投屏（盲玩安全视图）';
      container.appendChild(h);
      const sub = document.createElement('p');
      sub.textContent = d.round.marketHeaderTitle + '：PE ' + d.round.marketPeDisplay + ' / PB ' + d.round.marketPbDisplay +
        (d.round.showIndexLevel ? (' ｜ 指数点位 ' + d.round.indexOpenLevel) : '');
      container.appendChild(sub);

      const returnRound = d.round.status === 'revealed'
        ? { roundNo: d.round.roundNo, label: '第 ' + d.round.roundNo + ' 轮各标的涨跌', assets: d.round.assets || [] }
        : (d.prevRevealedRound && d.prevRevealedRound.assets
          ? { roundNo: d.prevRevealedRound.roundNo, label: '上一轮（第 ' + d.prevRevealedRound.roundNo + ' 轮）各标的涨跌', assets: d.prevRevealedRound.assets }
          : null);
      if (returnRound && returnRound.assets.length) {
        const ah = document.createElement('h3');
        ah.textContent = returnRound.label;
        container.appendChild(ah);
        const aWrap = document.createElement('div');
        aWrap.className = 'classroom-table-wrap';
        const aTbl = document.createElement('table');
        aTbl.className = 'classroom-table';
        aTbl.innerHTML = '<thead><tr><th>行业</th><th>标的</th><th>PE</th><th>PB</th><th>涨跌幅</th></tr></thead>';
        const aTb = document.createElement('tbody');
        returnRound.assets.forEach(function (a) {
          const tr = document.createElement('tr');
          if (a.assetType === 'bond') tr.className = 'row-bond';
          const nameText = a.stockName ? (a.alias + '（' + a.stockName + '）') : a.alias;
          [a.industryName, nameText, a.peDisplay || '—', a.pbDisplay || '—', P.formatReturnPct(a.returnRate)].forEach(function (v, idx) {
            const td = document.createElement('td');
            td.textContent = escapeText(v);
            if (idx === 4 && typeof a.returnRate === 'number') {
              if (a.returnRate > 0) td.className = 'ret-pos';
              else if (a.returnRate < 0) td.className = 'ret-neg';
            }
            tr.appendChild(td);
          });
          aTb.appendChild(tr);
        });
        aTbl.appendChild(aTb);
        aWrap.appendChild(aTbl);
        container.appendChild(aWrap);
      }

      if (d.leaderboard && d.leaderboard.length) {
        const lh = document.createElement('h3'); lh.textContent = '正式榜单';
        container.appendChild(lh);
        d.leaderboard.forEach(function (row) {
          const p = document.createElement('div');
          p.textContent = '第 ' + row.rank + ' 名 · ' + row.displayNickname + ' · ' + P.centsToWanDisplay(row.endingTotalCents) + ' 万元';
          container.appendChild(p);
        });
      }
    } catch (e) {
      container.textContent = '投屏加载失败：' + e.message;
    }
  }

  function makeActionBtn(label, cls, fn) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = cls;
    btn.textContent = label;
    btn.addEventListener('click', fn);
    return btn;
  }

    return {
      formatRoundStatus,
      formatSubmitStatus,
      renderTeacherClassroomList,
      loadTeacherConsole,
      loadTeacherCreationOptions,
      initTeacherIndustryRows,
      sampleTeacherSelection,
      loadTeacherPreview,
      runTeacherPrecheck,
      renderTeacherPreviewPlan,
      createClassroomFromTeacher,
      previewClassroomFromTeacher,
      confirmClassroomFromPreview,
      invalidateTeacherPreview,
      syncTeacherModeUi,
      syncTeacherYearRange,
      setTeacherRealCreateEnabled,
      renderTeacherCompanyNames,
      loadTeacherDetail,
      loadProjectorView,
      makeActionBtn,
    };
  }

  global.ClassroomTeacherView = { create: createClassroomTeacherView };
})(window);
