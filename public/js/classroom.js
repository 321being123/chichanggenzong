(function () {
  'use strict';

  const api = window.classroomApi;
  const P = window.classroomPresenter;

  const state = {
    me: null,
    accountIdentity: '',
    isAdmin: false,
    activeTab: 'lobby', // lobby | student | history | teacher | projector
    classroomId: null,
    pendingJoinClassroom: null,
    studentData: null,
    draftAllocations: {},
    draftVersion: 0,
    syncStatus: 'idle', // idle | saved_local | synced | submitted | sync_failed | conflict
    conflictInfo: null,
    isSubmitting: false,
    stateSeq: 0,
    lastKnownStateVersion: 0,
    sse: null,
    pollTimer: null,
    draftSyncTimer: null,
    teacherClassroomId: null,
    teacherClassrooms: [],
    teacherPage: 1,
    teacherTotal: 0,
    teacherTotalPages: 1,
    teacherDetailSeq: 0,
    teacherData: null,
    teacherSse: null,
    teacherSseClassroomId: null,
    teacherSseEverConnected: false,
    teacherPollTimer: null,
    teacherPollRecovering: false,
    teacherRefreshTimer: null,
    projectorRoundNo: null,
    sheet: {
      open: false,
      assetId: null,
      capCents: 0,
      maxWan: 0,
      selectedWan: 0,
      wheelDirty: false,
      dragStartY: 0,
      dragStartOffset: 0,
      currentOffset: 0,
      dragging: false,
    },
  };

  function $(id) {
    return document.getElementById(id);
  }

  function escapeText(v) {
    return String(v == null ? '' : v);
  }

  function setVisible(id, visible) {
    const el = $(id);
    if (el) el.hidden = !visible;
  }

  function showBanner(msg) {
    const el = $('cr-banner');
    if (!el) return;
    if (!msg) {
      el.hidden = true;
      el.textContent = '';
    } else {
      el.hidden = false;
      el.textContent = msg;
    }
  }

  async function confirmDialog(message, options) {
    if (typeof window.projectConfirm === 'function') {
      return window.projectConfirm(message, options);
    }
    return window.confirm(message);
  }

  function renderTabs() {
    const nav = $('cr-main-tabs');
    if (!nav) return;
    nav.textContent = '';
    const tabs = [{ id: 'lobby', label: '课堂列表 / 我的历史' }];
    if (state.classroomId && state.studentData && state.studentData.joined) {
      tabs.push({ id: 'student', label: '本轮配置' });
      tabs.push({ id: 'history', label: '投资历史与报告' });
    }
    if (state.isAdmin) {
      tabs.push({ id: 'teacher', label: '教师控制台' });
      if (state.teacherClassroomId) {
        tabs.push({ id: 'projector', label: '课堂投屏' });
      }
    }
    tabs.forEach(function (t) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'classroom-tab' + (state.activeTab === t.id ? ' active' : '');
      btn.textContent = t.label;
      btn.addEventListener('click', function () {
        switchTab(t.id);
      });
      nav.appendChild(btn);
    });
  }

  function switchTab(tabId) {
    state.activeTab = tabId;
    if (tabId !== 'teacher') disconnectTeacherSse();
    renderTabs();
    setVisible('view-lobby', tabId === 'lobby');
    setVisible('view-join-prompt', tabId === 'join-prompt');
    setVisible('view-student', tabId === 'student');
    setVisible('view-history', tabId === 'history');
    setVisible('view-teacher', tabId === 'teacher');
    setVisible('view-projector', tabId === 'projector');

    if (tabId === 'lobby') loadLobby();
    if (tabId === 'student') refreshStudentState();
    if (tabId === 'history') loadHistoryAndReport();
    if (tabId === 'teacher') loadTeacherConsole();
    if (tabId === 'projector') loadProjectorView();
  }

  function hasTeacherAction(profile) {
    if (window.SiteAuth && typeof window.SiteAuth.hasAction === 'function') {
      return window.SiteAuth.hasAction('classroom.teach');
    }
    const p = profile || state.me;
    if (!p) return false;
    if (p.actions && typeof p.actions['classroom.teach'] === 'boolean') return p.actions['classroom.teach'];
    return Array.isArray(p.permissions) && p.permissions.indexOf('classroom.teach') >= 0;
  }

  function refreshUserBadge() {
    const badge = $('cr-user-badge');
    const me = (window.SiteAuth && window.SiteAuth.getProfile()) || state.me;
    if (badge && me) {
      badge.textContent = (me.nickname || me.username) + (state.isAdmin ? ' · 模拟沙盘教师' : ' · 学员');
    }
  }

  function exitTeacherMode(reasonMessage) {
    disconnectTeacherSse();
    if (state.teacherReconnectTimer) {
      clearTimeout(state.teacherReconnectTimer);
      state.teacherReconnectTimer = null;
    }
    state.teacherReconnectAttempts = 0;
    state.teacherClassroomId = null;
    state.teacherClassrooms = [];
    state.teacherData = null;
    state.projectorRoundNo = null;
    state.isAdmin = hasTeacherAction();
    refreshUserBadge();
    renderTabs();
    // 教师失权或场次不可访问时清理教师数据并退出教师/投屏视图，学员记录与草稿保持不动
    if (state.activeTab === 'teacher' || state.activeTab === 'projector') {
      switchTab(state.classroomId ? 'student' : 'lobby');
    }
    if (reasonMessage) showBanner(reasonMessage);
  }

  async function init() {
    try {
      const me = (window.SiteAuth && typeof window.SiteAuth.refreshProfile === 'function')
        ? (await window.SiteAuth.refreshProfile({ reason: 'classroom-init' }))
        : (await api.getMe());
      if (!me || !me.username) {
        window.location.href = '/login.html?redirect=' + encodeURIComponent(window.location.pathname + window.location.search);
        return;
      }
      if (window.SiteAuth && !window.SiteAuth.getUsername()) {
        window.SiteAuth.setProfile(me, { reason: 'classroom-init' });
      }
      state.me = me;
      state.accountIdentity = me.accountIdentity || me.username;
      state.isAdmin = hasTeacherAction(me);
      window.username = me.username;
      window.accountIdentity = state.accountIdentity;
      refreshUserBadge();

      const params = new URLSearchParams(window.location.search);
      const previewId = params.get('preview');
      if (previewId) {
        $('cr-main-tabs').hidden = true;
        await renderTeacherPreviewPlan(previewId);
        return;
      }

      window.addEventListener('site:permission-refreshed', function () {
        const nextTeacher = hasTeacherAction();
        const prevTeacher = state.isAdmin;
        state.isAdmin = nextTeacher;
        refreshUserBadge();
        if (prevTeacher && !nextTeacher) {
          exitTeacherMode('您的「模拟沙盘教师」权限已被收回，已退出教师控制台（学员记录已保留）');
        } else if (!prevTeacher && nextTeacher) {
          renderTabs();
        }
      });
      window.addEventListener('site:permissions-updated', function () {
        const nextTeacher = hasTeacherAction();
        const prevTeacher = state.isAdmin;
        state.isAdmin = nextTeacher;
        refreshUserBadge();
        if (prevTeacher && !nextTeacher) {
          exitTeacherMode('您的「模拟沙盘教师」权限已被收回，已退出教师控制台（学员记录已保留）');
        } else if (!prevTeacher && nextTeacher) {
          renderTabs();
        }
      });

      bindEvents();

      const code = params.get('code');
      const cid = params.get('classroomId');
      const view = params.get('view');

      if (code) {
        await handleJoinByCode(code);
      } else if (cid) {
        state.classroomId = Number(cid);
        await enterClassroom(state.classroomId);
      } else if (view === 'teacher' && state.isAdmin) {
        switchTab('teacher');
      } else {
        switchTab('lobby');
      }
    } catch (e) {
      showBanner('初始化失败：' + (e && e.message ? e.message : '请刷新重试'));
    }
  }

  function bindEvents() {
    $('join-code-btn').addEventListener('click', function () {
      const code = $('join-code-input').value.trim();
      if (code) handleJoinByCode(code);
    });
    $('join-confirm-btn').addEventListener('click', confirmJoinClassroom);
    $('join-cancel-btn').addEventListener('click', function () { switchTab('lobby'); });

    $('btn-clear-all').addEventListener('click', function () {
      applyQuickWholeAction('clear');
    });
    $('btn-restore-open').addEventListener('click', function () {
      applyQuickWholeAction('restore');
    });
    $('btn-save-draft').addEventListener('click', function () {
      syncDraftToServer(true);
    });
    $('btn-submit-round').addEventListener('click', submitCurrentRound);
    $('btn-save-note').addEventListener('click', saveNote);

    if ($('btn-teacher-create')) {
      $('btn-teacher-create').addEventListener('click', createClassroomFromTeacher);
    }
    if ($('btn-teacher-preview')) {
      $('btn-teacher-preview').addEventListener('click', previewClassroomFromTeacher);
    }
    if ($('btn-teacher-confirm')) {
      $('btn-teacher-confirm').addEventListener('click', confirmClassroomFromPreview);
    }
    if ($('teacher-new-mode')) {
      $('teacher-new-mode').addEventListener('change', function () {
        invalidateTeacherPreview();
        syncTeacherModeUi();
        if ($('teacher-new-mode').value === 'real') {
          setTeacherRealCreateEnabled(false);
          loadTeacherCreationOptions(false, true);
        } else {
          setTeacherRealCreateEnabled(true);
        }
      });
    }
    if ($('teacher-demo-variant')) {
      $('teacher-demo-variant').addEventListener('change', function () {
        invalidateTeacherPreview();
        syncTeacherModeUi();
      });
    }
    $('teacher-new-title').addEventListener('input', invalidateTeacherPreview);
    $('teacher-new-blind').addEventListener('change', function () {
      renderTeacherCompanyNames();
      $('teacher-precheck-result').textContent = '';
      invalidateTeacherPreview();
    });
    if ($('teacher-demo-seed')) {
      $('teacher-demo-seed').addEventListener('input', invalidateTeacherPreview);
    }
    if ($('teacher-start-year')) {
      $('teacher-start-year').addEventListener('input', function () {
        invalidateTeacherPreview();
        syncTeacherYearRange();
      });
      $('teacher-start-year').addEventListener('change', function () {
        if ($('teacher-new-mode') && $('teacher-new-mode').value === 'real') {
          setTeacherRealCreateEnabled(false);
          loadTeacherCreationOptions(false, true);
        }
      });
    }
    if ($('btn-teacher-precheck')) {
      $('btn-teacher-precheck').addEventListener('click', runTeacherPrecheck);
    }
    if ($('btn-teacher-sample-next')) {
      $('btn-teacher-sample-next').addEventListener('click', function () { sampleTeacherSelection(null, true); });
    }
    initTeacherIndustryRows();
    syncTeacherModeUi();
    syncTeacherYearRange();

    // 底部面板事件
    $('sheet-close-btn').addEventListener('click', closeAllocSheet);
    $('sheet-cancel-btn').addEventListener('click', closeAllocSheet);
    $('sheet-confirm-btn').addEventListener('click', confirmAllocSheet);
    document.querySelectorAll('.sheet-quick-row .cr-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        const targetCents = Number(btn.dataset.targetCents || 0);
        if (targetCents > state.sheet.capCents) return;
        setSheetCents(targetCents);
      });
    });
    $('sheet-amount-input').addEventListener('input', function () {
      state.sheet.wheelDirty = false;
      $('sheet-error').textContent = '';
    });
    $('alloc-sheet').addEventListener('click', function (e) {
      if (e.target === $('alloc-sheet')) closeAllocSheet();
    });

    document.addEventListener('keydown', function (e) {
      if (!state.sheet.open) return;
      if (e.key === 'Escape') closeAllocSheet();
      if (e.key === 'Enter') confirmAllocSheet();
    });

    bindWheelGestures();

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      if (state.classroomId && state.activeTab === 'student') {
        refreshStudentState();
      }
      // 回到前台立即补读教师人数；失败时由兜底轮询继续恢复（F-03）。
      if (state.activeTab === 'teacher' && state.teacherClassroomId) {
        loadTeacherDetail({ preserveScroll: true, throwOnError: true })
          .then(function () { state.teacherPollRecovering = false; })
          .catch(function () {
            startTeacherFallbackPolling({ recovering: true });
          });
        if (!(state.teacherSse && state.teacherSse.readyState === 1)) {
          startTeacherFallbackPolling();
        }
      }
    });
    window.addEventListener('online', function () {
      if (state.classroomId && state.activeTab === 'student') {
        refreshStudentState();
        if (state.syncStatus === 'saved_local' || state.syncStatus === 'sync_failed') {
          syncDraftToServer(false);
        }
      }
    });
  }

  // ---------- 课堂列表与扫码进场 ----------

  async function loadLobby(opts) {
    const wrap = $('my-classrooms-list');
    wrap.textContent = '加载中...';
    try {
      const data = await api.listMyClassrooms();
      const items = data.items || [];
      wrap.textContent = '';
      if (!items.length) {
        const p = document.createElement('p');
        p.textContent = '暂无参加记录，可输入场次代码或扫描课堂二维码加入。';
        wrap.appendChild(p);
        return;
      }
      items.forEach(function (it) {
        const card = document.createElement('div');
        card.className = 'classroom-card';
        const title = document.createElement('div');
        title.style.fontWeight = '700';
        title.textContent = it.title + '（' + it.classroomCode + '）';
        const meta = document.createElement('div');
        meta.className = 'stat-sub';
        meta.textContent = '昵称：' + it.displayNickname +
          ' ｜ 第 ' + it.currentRound + '/' + it.totalRounds + ' 轮' +
          ' ｜ 最新总资产：' + P.centsToWanDisplay(it.latestEndingTotalCents) + ' 万元';
        const btnRow = document.createElement('div');
        btnRow.className = 'classroom-btn-group cr-mt-10';
        const enterBtn = document.createElement('button');
        enterBtn.type = 'button';
        enterBtn.className = 'cr-btn cr-btn-primary';
        enterBtn.textContent = it.status === 'completed' ? '查看结课报告' : '进入课堂';
        enterBtn.addEventListener('click', function () {
          state.classroomId = it.classroomId;
          if (it.status === 'completed') {
            enterClassroom(it.classroomId, 'history');
          } else {
            enterClassroom(it.classroomId, 'student');
          }
        });
        btnRow.appendChild(enterBtn);
        card.appendChild(title);
        card.appendChild(meta);
        card.appendChild(btnRow);
        wrap.appendChild(card);
      });
    } catch (e) {
      wrap.textContent = '加载失败：' + e.message;
      if (opts && opts.throwOnError) throw e;
    }
  }

  async function handleJoinByCode(code) {
    showBanner('');
    try {
      const res = await api.resolveByCode(code);
      const c = res.classroom;
      state.classroomId = c.classroomId;
      const st = await api.getStudentState(c.classroomId);
      if (st.joined) {
        await enterClassroom(c.classroomId, c.status === 'completed' ? 'history' : 'student');
        return;
      }
      if (c.status === 'completed') {
        showBanner('该场次已完成，已关闭新学员入场。');
        switchTab('lobby');
        return;
      }
      state.pendingJoinClassroom = c;
      $('join-prompt-title').textContent = '加入课堂：' + c.title;
      $('join-prompt-desc').textContent = '场次代码：' + c.classroomCode +
        (c.mode === 'demo' ? '（演示场次·教学示例数据）' : '') +
        '。首次加入请填写课堂昵称：';
      $('join-nickname-input').value = state.me.nickname || '';
      $('join-error').textContent = '';
      switchTab('join-prompt');
    } catch (e) {
      showBanner('无法进入场次：' + e.message);
      switchTab('lobby');
    }
  }

  async function confirmJoinClassroom() {
    const c = state.pendingJoinClassroom;
    if (!c) return;
    const nick = $('join-nickname-input').value.trim();
    if (!nick) {
      $('join-error').textContent = '请填写课堂昵称';
      return;
    }
    try {
      const res = await api.joinClassroom(c.classroomId, nick);
      if (res.nicknameAdjusted) {
        showBanner('场内已有同名昵称，系统已为您分配显示昵称：' + res.member.displayNickname);
      }
      state.classroomId = c.classroomId;
      await enterClassroom(c.classroomId, 'student');
    } catch (e) {
      $('join-error').textContent = e.message;
    }
  }

  async function enterClassroom(classroomId, targetTab) {
    state.classroomId = classroomId;
    connectSse(classroomId);
    await refreshStudentState();
    switchTab(targetTab || 'student');
  }

  // ---------- SSE + 兜底轮询 ----------

  function connectSse(classroomId) {
    disconnectSse();
    const es = api.openEventStream(classroomId);
    if (!es) {
      startFallbackPolling();
      return;
    }
    state.sse = es;
    es.addEventListener('connected', function () {
      stopFallbackPolling();
    });
    es.addEventListener('state_change', function (ev) {
      stopFallbackPolling();
      try {
        const payload = JSON.parse(ev.data || '{}');
        if (Number(payload.stateVersion) > state.lastKnownStateVersion) {
          refreshStudentState();
        }
      } catch (e) {
        refreshStudentState();
      }
    });
    es.onerror = function () {
      startFallbackPolling();
    };
  }

  function disconnectSse() {
    if (state.sse) {
      try { state.sse.close(); } catch (e) {}
      state.sse = null;
    }
    stopFallbackPolling();
  }

  function startFallbackPolling() {
    if (state.pollTimer) return;
    function scheduleNext() {
      const jitter = Math.floor(Math.random() * 1500);
      state.pollTimer = setTimeout(async function () {
        state.pollTimer = null;
        if (!document.hidden && navigator.onLine && state.classroomId && state.activeTab === 'student') {
          await refreshStudentState();
        }
        if (!state.sse || state.sse.readyState !== 1) {
          scheduleNext();
        }
      }, 5000 + jitter);
    }
    scheduleNext();
  }

  function stopFallbackPolling() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  // ---------- 视口位置保护（轮次切换/锁单/开盘/实时刷新都不应把页面弹回顶部）----------

  function captureScrollPosition() {
    return {
      x: Number(window.scrollX || window.pageXOffset || 0),
      y: Number(window.scrollY || window.pageYOffset || 0),
    };
  }

  function restoreScrollPosition(pos) {
    if (!pos) return;
    const apply = function () {
      try { window.scrollTo(pos.x || 0, pos.y || 0); } catch (e) { /* 老浏览器忽略 */ }
    };
    apply();
    // DOM 重排后高度变化可能把滚动位置钳回顶部，下一帧再恢复一次。
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(apply);
  }

  // ---------- 教师端实时刷新（学员提交后必须更新已提交人数）----------

  function scheduleTeacherDetailRefresh() {
    if (state.teacherRefreshTimer) clearTimeout(state.teacherRefreshTimer);
    state.teacherRefreshTimer = setTimeout(function () {
      state.teacherRefreshTimer = null;
      if (state.activeTab === 'teacher' && state.teacherClassroomId) {
        loadTeacherDetail({ preserveScroll: true, throwOnError: true })
          .catch(function () { startTeacherFallbackPolling({ recovering: true }); });
      }
    }, 350);
  }

  function startTeacherFallbackPolling(opts) {
    if (opts && opts.recovering) state.teacherPollRecovering = true;
    if (state.teacherPollTimer) return;
    function scheduleNext() {
      const jitter = Math.floor(Math.random() * 1500);
      state.teacherPollTimer = setTimeout(function () {
        state.teacherPollTimer = null;
        const shouldRead = !document.hidden && navigator.onLine
          && state.activeTab === 'teacher' && state.teacherClassroomId;
        if (shouldRead) {
          loadTeacherDetail({ preserveScroll: true, throwOnError: true })
            .then(function () {
              // 补读成功即退出恢复模式；若 SSE 仍未连上，继续兜底轮询。
              state.teacherPollRecovering = false;
            })
            .catch(function () {
              // 一次失败不允许让轮询停摆，下一次继续重试。
              state.teacherPollRecovering = true;
            })
            .then(function () {
              const sseOpen = Boolean(state.teacherSse && state.teacherSse.readyState === 1);
              if (state.teacherPollRecovering || !sseOpen) scheduleNext();
            });
          return;
        }
        if (!(state.teacherSse && state.teacherSse.readyState === 1)) scheduleNext();
      }, 8000 + jitter);
    }
    scheduleNext();
  }

  function stopTeacherFallbackPolling() {
    if (state.teacherPollTimer) {
      clearTimeout(state.teacherPollTimer);
      state.teacherPollTimer = null;
    }
  }

  function disconnectTeacherSse() {
    if (state.teacherRefreshTimer) {
      clearTimeout(state.teacherRefreshTimer);
      state.teacherRefreshTimer = null;
    }
    if (state.teacherReconnectTimer) {
      clearTimeout(state.teacherReconnectTimer);
      state.teacherReconnectTimer = null;
    }
    if (state.teacherSse) {
      try { state.teacherSse.close(); } catch (e) {}
      state.teacherSse = null;
    }
    state.teacherSseClassroomId = null;
    state.teacherSseEverConnected = false;
    state.teacherPollRecovering = false;
    stopTeacherFallbackPolling();
  }

  let teacherProbeInFlight = null;

  async function probeTeacherChannelAfterError(targetId) {
    if (teacherProbeInFlight) return teacherProbeInFlight;
    teacherProbeInFlight = (async function () {
      try {
        if (window.SiteAuth && typeof window.SiteAuth.refreshProfile === 'function') {
          await window.SiteAuth.refreshProfile({ reason: 'teacher-sse-error', dropOnSwitch: true });
        }
        if (!hasTeacherAction()) {
          exitTeacherMode('您的「模拟沙盘教师」权限已被收回，已退出教师控制台（学员记录已保留）');
          return;
        }
        await loadTeacherDetail({ preserveScroll: true, throwOnError: true, skipConnectSse: true });
        if (state.teacherSse || state.activeTab !== 'teacher' || Number(state.teacherClassroomId) !== targetId) return;
        // 权限与场次仍然有效：判定为瞬时网络中断，先启兜底轮询并按有界退避重连教师 SSE（连上 connected 后自动停轮询）
        startTeacherFallbackPolling({ recovering: true });
        const attempt = Number(state.teacherReconnectAttempts || 0) + 1;
        state.teacherReconnectAttempts = attempt;
        if (attempt <= 5 && state.activeTab === 'teacher' && Number(state.teacherClassroomId) === targetId) {
          const delayMs = Math.min(2000 * Math.pow(2, attempt - 1), 30000);
          state.teacherReconnectTimer = setTimeout(function () {
            state.teacherReconnectTimer = null;
            if (state.activeTab === 'teacher' && Number(state.teacherClassroomId) === targetId && hasTeacherAction()) {
              connectTeacherSse(targetId);
            }
          }, delayMs);
        }
      } catch (err) {
        const status = err && Number(err.status || 0);
        if (status === 401) {
          window.location.href = '/login.html?redirect=' + encodeURIComponent(window.location.pathname + window.location.search);
          return;
        }
        if (status === 403 || status === 404) {
          exitTeacherMode((err && err.message) || '当前无权访问该课堂教师视图，已退出（学员记录已保留）');
          return;
        }
        startTeacherFallbackPolling({ recovering: true });
      } finally {
        teacherProbeInFlight = null;
      }
    })();
    return teacherProbeInFlight;
  }

  function connectTeacherSse(classroomId) {
    const targetId = Number(classroomId);
    if (!targetId || !hasTeacherAction()) return;
    if (state.teacherSse && Number(state.teacherSseClassroomId) === targetId) return;
    disconnectTeacherSse();
    const es = typeof api.openTeacherEventStream === 'function'
      ? api.openTeacherEventStream(targetId)
      : api.openEventStream(targetId);
    if (!es) {
      startTeacherFallbackPolling();
      return;
    }
    state.teacherSse = es;
    state.teacherSseClassroomId = targetId;
    es.addEventListener('connected', function () {
      const reconnected = state.teacherSseEverConnected;
      state.teacherSseEverConnected = true;
      state.teacherReconnectAttempts = 0;
      stopTeacherFallbackPolling();
      if (reconnected && state.activeTab === 'teacher' && Number(state.teacherClassroomId) === targetId) {
        loadTeacherDetail({ preserveScroll: true, throwOnError: true })
          .then(function () { state.teacherPollRecovering = false; })
          .catch(function () { startTeacherFallbackPolling({ recovering: true }); });
      }
    });
    es.addEventListener('state_change', function (ev) {
      stopTeacherFallbackPolling();
      if (Number(state.teacherClassroomId) !== targetId) return;
      try { JSON.parse(ev.data || '{}'); } catch (e) {}
      scheduleTeacherDetailRefresh();
    });
    es.addEventListener('access_revoked', function (ev) {
      let info = {};
      try { info = JSON.parse(ev.data || '{}'); } catch (e) {}
      disconnectTeacherSse();
      if (window.SiteAuth && typeof window.SiteAuth.refreshProfile === 'function') {
        window.SiteAuth.refreshProfile({ reason: 'teacher-sse-revoked', dropOnSwitch: true });
      }
      const msg = info.reason === 'handover'
        ? '该课堂已由站点所有者移交给其他教师，已退出教师控制台'
        : info.reason === 'classroom_deleted'
          ? '该课堂已被删除，已退出教师控制台'
          : '您的模拟沙盘教师权限已被收回，已退出教师控制台（学员记录已保留）';
      exitTeacherMode(msg);
    });
    es.onerror = function () {
      // 原生 EventSource 的 onerror 无法提供可靠 HTTP 状态码：先关闭旧连接阻止自动盲重试，
      // 再通过一次合并的权限与状态请求区分「失权/接管」与「瞬时网络故障」。
      if (state.teacherSse === es) {
        try { es.close(); } catch (e) {}
        state.teacherSse = null;
      }
      probeTeacherChannelAfterError(targetId);
    };
  }

  // ---------- 学员端状态与渲染 ----------

  async function refreshStudentState() {
    if (!state.classroomId) return;
    const seq = ++state.stateSeq;
    try {
      const data = await api.getStudentState(state.classroomId);
      if (seq !== state.stateSeq) return; // 丢弃乱序/过期响应
      state.studentData = data;
      if (!data.joined) return;
      state.lastKnownStateVersion = data.classroom.stateVersion;

      // 恢复草稿（按 accountIdentity + classroomId + roundNo 隔离，保留原始 baseVersion 防止覆盖新版本）
      const rNo = data.round.roundNo;
      const local = P.readLocalDraft(window.localStorage, state.accountIdentity, state.classroomId, rNo);
      const resolved = P.resolveInitialDraftState({
        localDraft: local,
        serverDraft: data.draft,
        serverSubmission: data.submission,
        defaultAllocations: data.account.defaultAllocations,
      });
      state.draftAllocations = resolved.draftAllocations;
      state.draftVersion = resolved.draftVersion;
      state.syncStatus = resolved.syncStatus;
      state.conflictInfo = resolved.conflictInfo;

      renderTabs();
      if (state.activeTab === 'student') renderStudentView();
    } catch (e) {
      showBanner('状态刷新失败：' + e.message);
    }
  }

  function isCurrentConfigSubmitted() {
    const d = state.studentData;
    if (!d || !d.submission || !d.submission.allocations) return false;
    return P.canonicalizeAllocationsJson(state.draftAllocations) ===
      P.canonicalizeAllocationsJson(d.submission.allocations);
  }

  function updateStudentSubmitButton() {
    const btn = $('btn-submit-round');
    if (!btn) return;
    const d = state.studentData;
    const canConfigure = Boolean(d && d.joined && d.eligibleThisRound && d.round && d.round.status === 'configuring');
    const submittedMatch = isCurrentConfigSubmitted();
    btn.disabled = !canConfigure || state.isSubmitting || submittedMatch;
    btn.textContent = state.isSubmitting ? '提交中...' : (submittedMatch ? '已提交' : '正式提交');
  }

  function updateSyncPill() {
    const pill = $('sync-status-pill');
    if (!pill) return;
    pill.className = 'sync-pill';
    const effective = isCurrentConfigSubmitted()
      ? 'submitted'
      : (state.syncStatus === 'submitted' ? 'synced' : state.syncStatus);
    if (effective === 'saved_local') pill.textContent = '已保存到本机';
    else if (effective === 'synced') { pill.textContent = '已同步'; pill.classList.add('ok'); }
    else if (effective === 'submitted') { pill.textContent = '已提交'; pill.classList.add('ok'); }
    else if (effective === 'sync_failed') { pill.textContent = '同步失败（已保留本机）'; pill.classList.add('error'); }
    else if (effective === 'conflict') { pill.textContent = '草稿版本冲突'; pill.classList.add('error'); }
    else pill.textContent = '期初默认配置';
  }

  function renderStudentView() {
    const d = state.studentData;
    if (!d || !d.joined) return;
    const c = d.classroom;
    const r = d.round;
    const acct = d.account;

    $('cr-page-title').textContent = c.title + ' · 第 ' + r.roundNo + '/' + c.totalRounds + ' 轮';

    const openingCents = acct.openingTotalCents;
    const allocSum = P.computeAllocatedSumCents(state.draftAllocations);
    const cashCents = Math.max(0, openingCents - allocSum);

    const grid = $('student-summary-grid');
    grid.textContent = '';

    const rankText = acct.latestRank == null
      ? '待结算'
      : (acct.latestRankIsReference
        ? ('参考第 ' + acct.latestRank + ' 名 / ' + acct.latestParticipantCount + ' 人')
        : ('第 ' + acct.latestRank + ' 名 / ' + acct.latestParticipantCount + ' 人'));

    const mktText = r.showIndexLevel
      ? (Number(r.indexOpenLevel).toFixed(2) + (r.indexEndLevel != null ? (' → ' + Number(r.indexEndLevel).toFixed(2)) : ''))
      : ('PE ' + r.marketPeDisplay + ' / PB ' + r.marketPbDisplay);
    const mktSub = r.showIndexLevel ? ('PE ' + r.marketPeDisplay + ' / PB ' + r.marketPbDisplay) : (c.mode === 'demo' ? '教学示例数据' : '市场估值');

    const boxes = [
      { label: '本轮期初总资产', value: P.centsToWanDisplay(openingCents) + ' 万', sub: '昵称：' + d.member.displayNickname },
      { label: '剩余现金', value: P.centsToWanDisplay(cashCents) + ' 万', sub: '未分配自动计入现金' },
      { label: '最近已结算排名', value: rankText, sub: acct.latestSettledRound ? ('第 ' + acct.latestSettledRound + ' 轮') : '首轮结算前' },
      { label: r.marketHeaderTitle, value: mktText, sub: mktSub },
    ];
    boxes.forEach(function (b) {
      const box = document.createElement('div');
      box.className = 'stat-box';
      const l = document.createElement('div'); l.className = 'stat-label'; l.textContent = b.label;
      const v = document.createElement('div'); v.className = 'stat-value'; v.textContent = b.value;
      const s = document.createElement('div'); s.className = 'stat-sub'; s.textContent = b.sub;
      box.appendChild(l); box.appendChild(v); box.appendChild(s);
      grid.appendChild(box);
    });

    // 状态横幅与按钮可用性
    const canConfigure = d.eligibleThisRound && r.status === 'configuring';
    const hasSubmitted = Boolean(d.submission && d.submission.allocations);
    const isSubmittedMatch = isCurrentConfigSubmitted();
    $('btn-clear-all').disabled = !canConfigure;
    $('btn-restore-open').disabled = !canConfigure;
    $('btn-save-draft').disabled = !d.eligibleThisRound || r.status === 'revealed';
    updateStudentSubmitButton();

    if (!d.eligibleThisRound) {
      showBanner('您是在本轮锁单/揭晓后加入的，请等待第 ' + (r.roundNo + 1) + ' 轮开放配置后参排。');
    } else if (r.status === 'pending') {
      showBanner('本轮尚未开放配置，请等待教师开盘。');
    } else if (r.status === 'locked') {
      showBanner('本轮已锁单，有效提交已冻结；若需修改请等待教师解锁。');
    } else if (r.status === 'revealed') {
      showBanner('本轮已揭晓并完成结算！' + (r.roundNo < c.totalRounds ? '请等待教师开启下一轮。' : '全部 15 轮已结束，可前往「投资历史与报告」查看结课报告。'));
    } else if (isSubmittedMatch) {
      showBanner('已提交成功，当前配置已作为本轮有效提交；修改投资配置后可重新提交。');
    } else if (hasSubmitted) {
      showBanner('投资配置已修改，请点击「正式提交」以更新本轮有效提交。');
    } else {
      showBanner(c.mode === 'demo' ? '当前为演示场次（教学示例数据），可自由配置并点击「正式提交」。' : '');
    }

    // 暂停策略转现金提示
    const liqBox = $('student-liquidation-box');
    if (acct.liquidationEvents && acct.liquidationEvents.length) {
      liqBox.hidden = false;
      liqBox.textContent = '本轮开盘前，因策略暂停已自动转入现金：' + acct.liquidationEvents.map(function (ev) {
        return ev.alias + ' ' + P.centsToWanDisplay(ev.amountCents) + ' 万元（' + ev.reason + '）';
      }).join('；');
    } else {
      liqBox.hidden = true;
    }

    // 冲突提示
    renderConflictBox();
    updateSyncPill();

    // 渲染资产配置表
    const isRevealed = r.status === 'revealed';
    $('th-round-return').hidden = !isRevealed;
    const tbody = $('student-alloc-tbody');
    tbody.textContent = '';

    (r.assets || []).forEach(function (a) {
      const tr = document.createElement('tr');
      if (a.assetType === 'bond') tr.className = 'row-bond';
      if (a.paused) tr.className += ' row-paused';

      const tdInd = document.createElement('td');
      tdInd.textContent = a.industryName;

      const tdName = document.createElement('td');
      tdName.textContent = a.alias;
      if (a.stockName) {
        const nameSub = document.createElement('div');
        nameSub.className = 'stat-sub cr-stock-name-sub';
        nameSub.textContent = a.stockName + (a.canonicalCode ? (' ' + a.canonicalCode) : '');
        tdName.appendChild(nameSub);
      }
      if (a.paused && a.pauseReason) {
        const span = document.createElement('div');
        span.className = 'stat-sub';
        span.textContent = '暂停：' + a.pauseReason;
        tdName.appendChild(span);
      }
      if (a.assetType === 'cb' && a.cbInfo) {
        const span = document.createElement('div');
        span.className = 'stat-sub';
        span.textContent = '期初价 ' + a.cbInfo.openPrice + ' ｜ 转股价值 ' + a.cbInfo.conversionValue + ' ｜ 溢价 ' + a.cbInfo.premiumPct + '% ｜ 剩 ' + a.cbInfo.remainingYears + ' 年';
        tdName.appendChild(span);
      }

      const tdPe = document.createElement('td');
      tdPe.textContent = a.peDisplay || '—';

      const tdPb = document.createElement('td');
      tdPb.textContent = a.pbDisplay || '—';

      const tdAlloc = document.createElement('td');
      const curCents = Number(state.draftAllocations[a.assetId] || 0);
      const cellBtn = document.createElement('button');
      cellBtn.type = 'button';
      cellBtn.className = 'alloc-cell-btn' + (curCents > 0 ? ' has-value' : '');
      cellBtn.textContent = P.centsToWanDisplay(curCents);
      cellBtn.disabled = !canConfigure || a.paused;
      cellBtn.addEventListener('click', function () {
        openAllocSheet(a);
      });
      tdAlloc.appendChild(cellBtn);

      tr.appendChild(tdInd);
      tr.appendChild(tdName);
      tr.appendChild(tdPe);
      tr.appendChild(tdPb);
      tr.appendChild(tdAlloc);

      if (isRevealed) {
        const tdRet = document.createElement('td');
        const retVal = a.returnRate;
        tdRet.textContent = P.formatReturnPct(retVal);
        if (retVal > 0) tdRet.className = 'ret-pos';
        else if (retVal < 0) tdRet.className = 'ret-neg';
        tr.appendChild(tdRet);
      }

      tbody.appendChild(tr);
    });

    // 策略成分说明（第 8 轮起）
    const stratCard = $('student-strategy-details');
    const stratAssets = (r.assets || []).filter(function (a) { return a.assetType === 'strategy'; });
    if (stratAssets.length) {
      stratCard.hidden = false;
      stratCard.textContent = '';
      const h = document.createElement('h3');
      h.textContent = '策略基金当轮成分（期初估值选样）';
      stratCard.appendChild(h);
      stratAssets.forEach(function (sa) {
        const p = document.createElement('p');
        p.className = 'stat-sub';
        if (sa.paused) {
          p.textContent = sa.alias + '：' + sa.pauseReason;
        } else {
          p.textContent = sa.alias + '：' + (sa.constituents || []).map(function (c) {
            return c.alias + '（' + c.weightPct + '%，' + c.metricDisplay + '）';
          }).join('、');
        }
        stratCard.appendChild(p);
      });
    } else {
      stratCard.hidden = true;
    }

    // 揭晓后展示本轮正式榜单
    const lbCard = $('student-leaderboard-card');
    if (isRevealed && d.leaderboard) {
      lbCard.hidden = false;
      lbCard.textContent = '';
      const h = document.createElement('h3');
      h.textContent = '第 ' + r.roundNo + ' 轮正式排名';
      lbCard.appendChild(h);
      const wrap = document.createElement('div');
      wrap.className = 'classroom-table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'classroom-table';
      tbl.innerHTML = '<thead><tr><th>名次</th><th>课堂昵称</th><th>期末总资产（万元）</th><th>本轮盈亏（万元）</th></tr></thead>';
      const tb = document.createElement('tbody');
      d.leaderboard.forEach(function (row) {
        const tr = document.createElement('tr');
        if (row.isMe) tr.style.fontWeight = '700';
        const td1 = document.createElement('td'); td1.textContent = String(row.rank);
        const td2 = document.createElement('td'); td2.textContent = row.displayNickname + (row.isMe ? '（我）' : '');
        const td3 = document.createElement('td'); td3.textContent = P.centsToWanDisplay(row.endingTotalCents);
        const td4 = document.createElement('td'); td4.textContent = P.centsToWanDisplay(row.roundPnlCents);
        tr.appendChild(td1); tr.appendChild(td2); tr.appendChild(td3); tr.appendChild(td4);
        tb.appendChild(tr);
      });
      tbl.appendChild(tb);
      wrap.appendChild(tbl);
      lbCard.appendChild(wrap);
    } else {
      lbCard.hidden = true;
    }
  }

  function renderConflictBox() {
    const box = $('student-conflict-box');
    if (!state.conflictInfo) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.textContent = '';
    const msg = document.createElement('span');
    msg.textContent = '检测到另一设备已保存更新草稿（服务端版本 v' + state.conflictInfo.serverVersion + '）。请选择保留方式： ';
    const keepLocalBtn = document.createElement('button');
    keepLocalBtn.type = 'button';
    keepLocalBtn.className = 'cr-btn';
    keepLocalBtn.textContent = '保留本机修改并覆盖';
    keepLocalBtn.addEventListener('click', function () {
      state.draftVersion = state.conflictInfo.serverVersion;
      state.conflictInfo = null;
      syncDraftToServer(true);
    });
    const useServerBtn = document.createElement('button');
    useServerBtn.type = 'button';
    useServerBtn.className = 'cr-btn';
    useServerBtn.textContent = '采用服务端版本';
    useServerBtn.addEventListener('click', function () {
      state.draftAllocations = Object.assign({}, state.conflictInfo.serverAllocations || {});
      state.draftVersion = state.conflictInfo.serverVersion;
      state.conflictInfo = null;
      state.syncStatus = 'synced';
      P.writeLocalDraft(window.localStorage, state.accountIdentity, state.classroomId, state.studentData.round.roundNo, {
        allocations: state.draftAllocations,
        baseVersion: state.draftVersion,
        dirty: false,
      });
      renderStudentView();
    });
    box.appendChild(msg);
    box.appendChild(keepLocalBtn);
    box.appendChild(useServerBtn);
  }

  function applyQuickWholeAction(kind) {
    if (!state.studentData) return;
    if (kind === 'clear') {
      state.draftAllocations = {};
    } else {
      state.draftAllocations = Object.assign({}, state.studentData.account.defaultAllocations || {});
    }
    onDraftChanged();
  }

  function onDraftChanged() {
    const rNo = state.studentData.round.roundNo;
    state.syncStatus = 'saved_local';
    P.writeLocalDraft(window.localStorage, state.accountIdentity, state.classroomId, rNo, {
      allocations: state.draftAllocations,
      baseVersion: state.draftVersion,
      dirty: true,
    });
    renderStudentView();
    if (state.draftSyncTimer) clearTimeout(state.draftSyncTimer);
    state.draftSyncTimer = setTimeout(function () {
      if (navigator.onLine) syncDraftToServer(false);
    }, 600);
  }

  async function syncDraftToServer(manual) {
    if (!state.classroomId || !state.studentData) return;
    const sentClassroomId = state.classroomId;
    const sentRoundNo = state.studentData.round.roundNo;
    const sentAllocations = Object.assign({}, state.draftAllocations);
    const sentJson = P.canonicalizeAllocationsJson(sentAllocations);
    const sentBaseVersion = state.draftVersion;

    try {
      const res = await api.saveDraft(sentClassroomId, sentRoundNo, sentAllocations, sentBaseVersion);
      if (state.classroomId !== sentClassroomId || !state.studentData || state.studentData.round.roundNo !== sentRoundNo) {
        return;
      }
      if (res.status === 409 && res.data && res.data.conflict) {
        state.syncStatus = 'conflict';
        state.conflictInfo = res.data;
        renderStudentView();
        return;
      }
      if (!res.ok) {
        state.syncStatus = 'sync_failed';
        updateSyncPill();
        if (manual) showBanner('保存草稿失败：' + (res.data.error || '请重试'));
        return;
      }

      const reconciled = P.reconcileDraftSyncSuccess({
        sentClassroomId: sentClassroomId,
        sentRoundNo: sentRoundNo,
        sentJson: sentJson,
        currentClassroomId: state.classroomId,
        currentRoundNo: state.studentData.round.roundNo,
        currentAllocations: state.draftAllocations,
        serverVersion: res.data.draftVersion,
        currentSyncStatus: state.syncStatus,
      });
      if (!reconciled.sameContext) return;

      state.draftVersion = reconciled.draftVersion;
      state.conflictInfo = null;
      state.syncStatus = reconciled.nextSyncStatus;
      P.writeLocalDraft(window.localStorage, state.accountIdentity, state.classroomId, sentRoundNo, {
        allocations: state.draftAllocations,
        baseVersion: state.draftVersion,
        dirty: reconciled.dirty,
      });
      renderStudentView();

      if (!reconciled.matchesSent && navigator.onLine) {
        if (state.draftSyncTimer) clearTimeout(state.draftSyncTimer);
        state.draftSyncTimer = setTimeout(function () {
          syncDraftToServer(false);
        }, 300);
      }
    } catch (e) {
      state.syncStatus = 'sync_failed';
      updateSyncPill();
    }
  }

  async function submitCurrentRound() {
    if (state.isSubmitting || !state.classroomId || !state.studentData) return;
    const sentClassroomId = state.classroomId;
    const sentRoundNo = state.studentData.round.roundNo;
    const sentAllocations = Object.assign({}, state.draftAllocations);
    const sentJson = P.canonicalizeAllocationsJson(sentAllocations);
    const reqId = 'sub_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    state.isSubmitting = true;
    updateStudentSubmitButton();
    try {
      await api.submitAllocation(sentClassroomId, sentRoundNo, sentAllocations, reqId);
      state.isSubmitting = false;
      if (state.classroomId !== sentClassroomId || !state.studentData || state.studentData.round.roundNo !== sentRoundNo) {
        return;
      }
      state.studentData.submission = { allocations: sentAllocations };
      const reconciled = P.reconcileSubmitSuccess({
        sentClassroomId: sentClassroomId,
        sentRoundNo: sentRoundNo,
        sentJson: sentJson,
        currentClassroomId: state.classroomId,
        currentRoundNo: state.studentData.round.roundNo,
        currentAllocations: state.draftAllocations,
        currentSyncStatus: state.syncStatus,
      });
      if (!reconciled.sameContext) return;
      state.syncStatus = reconciled.nextSyncStatus;
      P.writeLocalDraft(window.localStorage, state.accountIdentity, state.classroomId, sentRoundNo, {
        allocations: state.draftAllocations,
        baseVersion: state.draftVersion,
        dirty: reconciled.dirty,
      });
      if (reconciled.matchesSent) {
        if (state.draftSyncTimer) {
          clearTimeout(state.draftSyncTimer);
          state.draftSyncTimer = null;
        }
        await refreshStudentState();
      } else {
        renderStudentView();
        if (navigator.onLine) syncDraftToServer(false);
      }
    } catch (e) {
      state.isSubmitting = false;
      updateStudentSubmitButton();
      showBanner('正式提交失败：' + e.message);
    }
  }

  // ---------- 底部半屏面板 & 闹钟式滚轮 ----------

  function openAllocSheet(asset) {
    const openingCents = state.studentData.account.openingTotalCents;
    const capCents = P.computeAssetCapCents(openingCents, state.draftAllocations, asset.assetId);
    const currentCents = Number(state.draftAllocations[asset.assetId] || 0);

    state.sheet.open = true;
    state.sheet.assetId = asset.assetId;
    state.sheet.openingCents = openingCents;
    state.sheet.capCents = capCents;
    state.sheet.maxWan = Math.floor(capCents / P.CENTS_PER_WAN);
    state.sheet.selectedWan = Math.min(state.sheet.maxWan, Math.floor(currentCents / P.CENTS_PER_WAN));
    state.sheet.wheelDirty = false; // 关键：仅打开关闭绝不把小数吸附成整万元

    $('sheet-asset-title').textContent = asset.alias + ' · 投入资金';
    $('sheet-cap-hint').textContent = '本项可投上限：' + P.centsToWanDisplay(capCents) + ' 万元（每格 1 万元）';
    $('sheet-amount-input').value = currentCents > 0 ? P.centsToWanStr(currentCents) : '';
    $('sheet-error').textContent = '';

    updateSheetQuickButtons();
    buildWheelItems(state.sheet.maxWan, state.sheet.selectedWan);
    $('alloc-sheet').hidden = false;
  }

  function updateSheetQuickButtons() {
    const items = P.computeQuickAllocButtons(state.sheet.openingCents, state.sheet.capCents);
    items.forEach(function (item) {
      const btn = $(item.id);
      if (!btn) return;
      btn.dataset.targetCents = String(item.targetCents);
      btn.disabled = item.disabled;
      btn.setAttribute('aria-disabled', item.disabled ? 'true' : 'false');
      btn.title = item.disabled
        ? ('超出可投上限（需 ' + P.centsToWanDisplay(item.targetCents) + ' 万元）')
        : ('设为 ' + P.centsToWanDisplay(item.targetCents) + ' 万元');
    });
  }

  function closeAllocSheet() {
    state.sheet.open = false;
    $('alloc-sheet').hidden = true;
  }

  function setSheetCents(cents) {
    const clamped = Math.max(0, Math.min(state.sheet.capCents, Math.trunc(Number(cents || 0))));
    state.sheet.wheelDirty = false;
    $('sheet-amount-input').value = clamped > 0 ? P.centsToWanStr(clamped) : '0';
    $('sheet-error').textContent = '';
    const wan = Math.min(state.sheet.maxWan, Math.floor(clamped / P.CENTS_PER_WAN));
    snapWheelToWan(wan, false);
  }

  function confirmAllocSheet() {
    let targetCents;
    if (state.sheet.wheelDirty) {
      targetCents = state.sheet.selectedWan * P.CENTS_PER_WAN;
    } else {
      const parsed = P.parseWanToCents($('sheet-amount-input').value);
      if (!parsed.ok) {
        $('sheet-error').textContent = parsed.error;
        return;
      }
      if (parsed.cents > state.sheet.capCents) {
        $('sheet-amount-input').value = P.centsToWanStr(state.sheet.capCents);
        $('sheet-error').textContent = '已超过本项上限，已自动调整为可投上限 ' + P.centsToWanDisplay(state.sheet.capCents) + ' 万元';
        return;
      }
      targetCents = parsed.cents;
    }

    if (targetCents <= 0) {
      delete state.draftAllocations[state.sheet.assetId];
    } else {
      state.draftAllocations[state.sheet.assetId] = targetCents;
    }
    closeAllocSheet();
    onDraftChanged();
  }

  function buildWheelItems(maxWan, selectedWan) {
    const list = $('sheet-wheel-list');
    list.textContent = '';
    for (let w = 0; w <= maxWan; w++) {
      const item = document.createElement('div');
      item.className = 'wheel-item' + (w === selectedWan ? ' selected' : '');
      item.textContent = w + ' 万元';
      item.dataset.wan = String(w);
      item.addEventListener('click', function () {
        snapWheelToWan(w, true);
      });
      list.appendChild(item);
    }
    snapWheelToWan(selectedWan, false);
  }

  function snapWheelToWan(wan, updateInput) {
    const clamped = Math.max(0, Math.min(state.sheet.maxWan, Math.round(wan)));
    state.sheet.selectedWan = clamped;
    // highlight box at top=66px (1.5 * 44px)
    const offset = 66 - clamped * 44;
    state.sheet.currentOffset = offset;
    const list = $('sheet-wheel-list');
    list.style.transform = 'translateY(' + offset + 'px)';
    Array.from(list.children).forEach(function (el, idx) {
      el.classList.toggle('selected', idx === clamped);
    });
    if (updateInput) {
      state.sheet.wheelDirty = true;
      $('sheet-amount-input').value = String(clamped);
      $('sheet-error').textContent = '';
    }
  }

  function bindWheelGestures() {
    const vp = $('sheet-wheel-viewport');
    if (!vp) return;

    vp.addEventListener('pointerdown', function (e) {
      state.sheet.dragging = true;
      state.sheet.dragStartY = e.clientY;
      state.sheet.dragStartOffset = state.sheet.currentOffset;
      vp.setPointerCapture(e.pointerId);
    });
    vp.addEventListener('pointermove', function (e) {
      if (!state.sheet.dragging) return;
      const dy = e.clientY - state.sheet.dragStartY;
      const nextOffset = state.sheet.dragStartOffset + dy;
      const rawWan = (66 - nextOffset) / 44;
      const clampedWan = Math.max(0, Math.min(state.sheet.maxWan, Math.round(rawWan)));
      $('sheet-wheel-list').style.transform = 'translateY(' + (66 - clampedWan * 44) + 'px)';
      state.sheet.selectedWan = clampedWan;
    });
    vp.addEventListener('pointerup', function () {
      if (!state.sheet.dragging) return;
      state.sheet.dragging = false;
      snapWheelToWan(state.sheet.selectedWan, true);
    });
    vp.addEventListener('wheel', function (e) {
      e.preventDefault();
      const step = e.deltaY > 0 ? 1 : -1;
      snapWheelToWan(state.sheet.selectedWan + step, true);
    }, { passive: false });
  }

  // ---------- 历史与第 15 轮报告 ----------

  async function loadHistoryAndReport() {
    if (!state.classroomId) return;
    try {
      const rep = await api.getReport(state.classroomId);
      const sumCard = $('report-summary-card');
      sumCard.hidden = false;
      sumCard.textContent = '';
      const h = document.createElement('h2');
      h.textContent = rep.ready ? '结课个人报告（共 15 轮）' : '阶段投资概览';
      const p = document.createElement('p');
      p.textContent = '起始资金：' + P.centsToWanDisplay(rep.summary.initialCashCents) + ' 万元 ｜ 期末资金：' +
        P.centsToWanDisplay(rep.summary.finalTotalCents) + ' 万元 ｜ 累计盈亏：' +
        P.centsToWanDisplay(rep.summary.totalPnlCents) + ' 万元（' + rep.summary.totalReturnPct + '%）';
      sumCard.appendChild(h);
      sumCard.appendChild(p);

      const tbody = $('history-tbody');
      tbody.textContent = '';
      (rep.rounds || []).forEach(function (r) {
        const tr = document.createElement('tr');
        const typeLabel = r.participationType === 'late_backfill'
          ? '迟到补录｜全现金'
          : (r.participationType === 'carried_over' ? '缺交沿用' : '正式提交');
        const rankLabel = r.isOfficialRanked
          ? ('第 ' + r.officialRank + ' 名 / ' + r.officialParticipantCount + ' 人')
          : ('参考第 ' + r.referenceRank + ' 名 / 参照 ' + r.officialParticipantCount + ' 人');
        [
          '第 ' + r.roundNo + ' 轮' + (r.calendarYear ? ('（' + r.calendarYear + '）') : ''),
          typeLabel,
          P.centsToWanDisplay(r.openingTotalCents),
          P.centsToWanDisplay(r.endingTotalCents),
          P.centsToWanDisplay(r.roundPnlCents),
          rankLabel,
        ].forEach(function (txt) {
          const td = document.createElement('td');
          td.textContent = txt;
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });

      $('after-class-note-input').value = rep.afterClassNote || '';
      $('note-save-status').textContent = '';
    } catch (e) {
      showBanner('加载历史报告失败：' + e.message);
    }
  }

  async function saveNote() {
    if (!state.classroomId) return;
    try {
      await api.saveAfterClassNote(state.classroomId, $('after-class-note-input').value);
      $('note-save-status').textContent = '已保存';
      $('note-save-status').className = 'sync-pill ok';
    } catch (e) {
      $('note-save-status').textContent = '保存失败：' + e.message;
      $('note-save-status').className = 'sync-pill error';
    }
  }

  const teacherView = (window.ClassroomTeacherView && typeof window.ClassroomTeacherView.create === 'function')
    ? window.ClassroomTeacherView.create({
      state, api, P, $, escapeText, setVisible, showBanner, confirmDialog,
      renderTabs, switchTab, connectTeacherSse, disconnectTeacherSse,
      stopTeacherFallbackPolling, scheduleTeacherDetailRefresh,
      captureScrollPosition, restoreScrollPosition, loadLobby, disconnectSse,
    }) : null;
  function formatRoundStatus() { return teacherView ? teacherView.formatRoundStatus.apply(teacherView, arguments) : (arguments[0] || '—'); }
  function formatSubmitStatus() { return teacherView ? teacherView.formatSubmitStatus.apply(teacherView, arguments) : (arguments[0] || '—'); }
  function renderTeacherClassroomList() { if (teacherView) return teacherView.renderTeacherClassroomList.apply(teacherView, arguments); }
  function loadTeacherConsole() { if (teacherView) return teacherView.loadTeacherConsole.apply(teacherView, arguments); }
  function loadTeacherCreationOptions() { if (teacherView) return teacherView.loadTeacherCreationOptions.apply(teacherView, arguments); }
  function initTeacherIndustryRows() { if (teacherView) return teacherView.initTeacherIndustryRows.apply(teacherView, arguments); }
  function sampleTeacherSelection() { if (teacherView) return teacherView.sampleTeacherSelection.apply(teacherView, arguments); }
  function loadTeacherPreview() { if (teacherView) return teacherView.loadTeacherPreview.apply(teacherView, arguments); }
  function runTeacherPrecheck() { if (teacherView) return teacherView.runTeacherPrecheck.apply(teacherView, arguments); }
  function renderTeacherPreviewPlan() { if (teacherView) return teacherView.renderTeacherPreviewPlan.apply(teacherView, arguments); }
  function createClassroomFromTeacher() { if (teacherView) return teacherView.createClassroomFromTeacher.apply(teacherView, arguments); }
  function previewClassroomFromTeacher() { if (teacherView) return teacherView.previewClassroomFromTeacher.apply(teacherView, arguments); }
  function confirmClassroomFromPreview() { if (teacherView) return teacherView.confirmClassroomFromPreview.apply(teacherView, arguments); }
  function invalidateTeacherPreview() { if (teacherView) return teacherView.invalidateTeacherPreview.apply(teacherView, arguments); }
  function syncTeacherModeUi() { if (teacherView) return teacherView.syncTeacherModeUi.apply(teacherView, arguments); }
  function syncTeacherYearRange() { if (teacherView) return teacherView.syncTeacherYearRange.apply(teacherView, arguments); }
  function setTeacherRealCreateEnabled() { if (teacherView) return teacherView.setTeacherRealCreateEnabled.apply(teacherView, arguments); }
  function renderTeacherCompanyNames() { if (teacherView) return teacherView.renderTeacherCompanyNames.apply(teacherView, arguments); }
  function loadTeacherDetail() { if (teacherView) return teacherView.loadTeacherDetail.apply(teacherView, arguments); }
  function loadProjectorView() { if (teacherView) return teacherView.loadProjectorView.apply(teacherView, arguments); }
  function makeActionBtn() { if (teacherView) return teacherView.makeActionBtn.apply(teacherView, arguments); }

  init();
})();
