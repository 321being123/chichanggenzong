// ========== 付费社群会员手机端一页登记逻辑（2026-12-01 权限三期 §11.3）==========
(function () {
  var PHONE_RE = /^1[3-9]\d{9}$/;
  var batchCode = new URLSearchParams(window.location.search).get('code') || '';
  var batchInfo = null;
  var submitting = false;

  function $(id) { return document.getElementById(id); }

  function showError(msg) {
    var el = $('join-error');
    if (!el) return;
    el.textContent = msg || '';
    el.style.display = msg ? 'block' : 'none';
  }

  function setMode(mode) {
    var isNew = mode === 'new';
    var regForm = $('join-register-form');
    var loginForm = $('join-login-form');
    var tabNew = $('tab-new-user');
    var tabExist = $('tab-existing-user');
    if (regForm) regForm.classList.toggle('js-hidden', !isNew);
    if (loginForm) loginForm.classList.toggle('js-hidden', isNew);
    if (tabNew) {
      tabNew.classList.toggle('active', isNew);
      tabNew.setAttribute('aria-selected', isNew ? 'true' : 'false');
    }
    if (tabExist) {
      tabExist.classList.toggle('active', !isNew);
      tabExist.setAttribute('aria-selected', !isNew ? 'true' : 'false');
    }
    showError('');
  }

  function showResult(icon, title, desc) {
    var claimForm = $('join-claim-form');
    var guestWrap = $('join-guest-wrap');
    var resultBox = $('join-result');
    if (claimForm) claimForm.classList.add('js-hidden');
    if (guestWrap) guestWrap.classList.add('js-hidden');
    if (resultBox) resultBox.classList.remove('js-hidden');
    if ($('join-result-icon')) $('join-result-icon').textContent = icon;
    if ($('join-result-title')) $('join-result-title').textContent = title;
    if ($('join-result-desc')) $('join-result-desc').textContent = desc;
  }

  function bindPwdToggle(btnId, inputId) {
    var btn = $(btnId);
    var inp = $(inputId);
    if (!btn || !inp) return;
    btn.addEventListener('click', function () {
      inp.type = inp.type === 'password' ? 'text' : 'password';
    });
  }

  function renderBatch(info) {
    batchInfo = info;
    $('join-loading').classList.add('js-hidden');
    $('join-content').classList.remove('js-hidden');
    $('join-title').textContent = info.title || '付费社群会员登记';
    $('join-subtitle').textContent = info.requireApproval
      ? '填写手机号与微信群昵称提交，群主核对通过后自动开通'
      : '专属单人激活通道，提交后立即开通会员权益';

    var metaHtml = '<span class="join-badge">角色：' + escapeHtml(info.roleName || '付费会员') + '</span>'
      + '<span class="join-badge">有效期至：' + escapeHtml(info.membershipExpiresDate || '') + '</span>';
    $('join-meta').innerHTML = metaHtml;

    if (info.myClaim && info.myClaim.status === 'approved') {
      showResult('✅', '本年度会员已开通', '您的账号（' + info.currentMember.username + '）已开通「' + info.roleName + '」，有效期至 ' + (info.myClaim.grantedExpiresDate || info.membershipExpiresDate) + '。');
      return;
    }

    if (!info.canSubmit) {
      var reason = !info.isActive ? '该登记链接已关闭。'
        : (info.linkExpired ? '该登记链接已过开放期限，请联系群主获取最新链接。'
          : '该登记链接名额已满，请联系群主确认。');
      showResult('⚠️', '当前无法提交登记', reason);
      return;
    }

    if (info.currentMember) {
      if (info.myClaim && info.myClaim.status === 'pending') {
        showResult('⏳', '已提交，等待群主核对', '您已使用手机号 ' + info.myClaim.submittedPhone + '（昵称：' + info.myClaim.submittedNickname + '）提交本年度登记。群主核对通过后将自动为您开通至 ' + info.membershipExpiresDate + '。');
        return;
      }
      var claimForm = $('join-claim-form');
      claimForm.classList.remove('js-hidden');
      var bannerText = '当前已登录账号：' + info.currentMember.username;
      if (info.currentMember.hasActiveRole && info.currentMember.currentExpiresDate) {
        bannerText += '（当前会员有效期至 ' + info.currentMember.currentExpiresDate + '）';
      }
      if (info.myClaim && info.myClaim.status === 'rejected') {
        bannerText += '。上次登记未通过' + (info.myClaim.reviewNote ? '（' + info.myClaim.reviewNote + '）' : '') + '，可修改后重新提交。';
      }
      $('join-account-banner').textContent = bannerText;
      $('claim-phone').value = (info.myClaim && info.myClaim.submittedPhone) || info.currentMember.phone || '';
      $('claim-nickname').value = (info.myClaim && info.myClaim.submittedNickname) || info.currentMember.nickname || '';
      return;
    }

    $('join-guest-wrap').classList.remove('js-hidden');
    setMode('new');
  }

  function handleClaimSuccess(claim, username) {
    if (claim && claim.status === 'approved') {
      showResult('🎉', '会员已立即开通', '账号 ' + username + ' 已获得「' + (batchInfo && batchInfo.roleName || '付费会员') + '」权限，有效期至 ' + (claim.grantedExpiresDate || batchInfo.membershipExpiresDate) + '。');
    } else {
      showResult('✅', '登记成功，等待群主核对', '账号 ' + username + ' 已登录，您可以先正常使用网站基础功能；群主核对通过后将自动开启「' + (batchInfo && batchInfo.roleName || '付费会员') + '」权限（有效期至 ' + ((claim && claim.membershipExpiresDate) || (batchInfo && batchInfo.membershipExpiresDate) || '') + '）。');
    }
  }

  async function init() {
    bindPwdToggle('reg-pwd-toggle', 'reg-password');
    bindPwdToggle('login-pwd-toggle', 'login-password');

    if ($('tab-new-user')) $('tab-new-user').addEventListener('click', function () { setMode('new'); });
    if ($('tab-existing-user')) $('tab-existing-user').addEventListener('click', function () { setMode('existing'); });

    if (!batchCode) {
      $('join-loading').classList.add('js-hidden');
      $('join-content').classList.remove('js-hidden');
      showResult('⚠️', '链接参数不完整', '请从微信群公告重新点击完整的会员登记链接。');
      return;
    }

    try {
      var res = await window.siteApi.get('/api/membership/batches/' + encodeURIComponent(batchCode));
      if (!res.ok) {
        $('join-loading').classList.add('js-hidden');
        $('join-content').classList.remove('js-hidden');
        showResult('⚠️', '链接无效或已失效', (res.payload && res.payload.error) || '请联系群主获取最新登记链接。');
        return;
      }
      renderBatch(res.payload);
    } catch (e) {
      $('join-loading').textContent = '网络异常，请刷新重试';
    }

    $('join-register-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      if (submitting) return;
      showError('');
      var phone = ($('reg-phone').value || '').replace(/[\s\-]+/g, '').trim();
      var nickname = ($('reg-nickname').value || '').trim();
      var password = $('reg-password').value || '';
      if (!PHONE_RE.test(phone)) return showError('请输入正确的 11 位手机号');
      if (!nickname) return showError('请填写你的微信群昵称，方便群主核对');
      if (password.length < 6) return showError('请设置至少 6 位登录密码');

      submitting = true;
      $('reg-submit-btn').disabled = true;
      try {
        var r = await window.siteApi.post('/api/membership/batches/' + encodeURIComponent(batchCode) + '/register', {
          phone: phone, nickname: nickname, password: password,
        });
        if (!r.ok) {
          if (r.payload && r.payload.code === 'PHONE_ALREADY_REGISTERED') {
            setMode('existing');
            $('login-identifier').value = phone;
            $('login-phone').value = phone;
            $('login-nickname').value = nickname;
          }
          showError((r.payload && r.payload.error) || '提交失败，请重试');
          return;
        }
        handleClaimSuccess(r.payload.claim, r.payload.username);
      } catch (err) {
        showError('网络错误，请稍后重试');
      } finally {
        submitting = false;
        $('reg-submit-btn').disabled = false;
      }
    });

    $('join-login-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      if (submitting) return;
      showError('');
      var identifier = ($('login-identifier').value || '').trim();
      var password = $('login-password').value || '';
      var phone = ($('login-phone').value || '').replace(/[\s\-]+/g, '').trim();
      var nickname = ($('login-nickname').value || '').trim();
      if (!identifier || !password) return showError('请填写原账号和密码');
      if (!PHONE_RE.test(phone)) return showError('请输入正确的 11 位核对手机号');
      if (!nickname) return showError('请填写你的微信群昵称');

      submitting = true;
      $('login-submit-btn').disabled = true;
      try {
        var r = await window.siteApi.post('/api/membership/batches/' + encodeURIComponent(batchCode) + '/login-claim', {
          identifier: identifier, password: password, phone: phone, nickname: nickname,
        });
        if (!r.ok) {
          showError((r.payload && r.payload.error) || '登录或提交失败');
          return;
        }
        handleClaimSuccess(r.payload.claim, r.payload.username);
      } catch (err) {
        showError('网络错误，请稍后重试');
      } finally {
        submitting = false;
        $('login-submit-btn').disabled = false;
      }
    });

    $('join-claim-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      if (submitting) return;
      showError('');
      var phone = ($('claim-phone').value || '').replace(/[\s\-]+/g, '').trim();
      var nickname = ($('claim-nickname').value || '').trim();
      if (!PHONE_RE.test(phone)) return showError('请输入正确的 11 位手机号');
      if (!nickname) return showError('请填写你的微信群昵称');

      submitting = true;
      $('claim-submit-btn').disabled = true;
      try {
        var r = await window.siteApi.post('/api/membership/batches/' + encodeURIComponent(batchCode) + '/claim', {
          phone: phone, nickname: nickname,
        });
        if (!r.ok) {
          showError((r.payload && r.payload.error) || '提交失败，请重试');
          return;
        }
        handleClaimSuccess(r.payload.claim, r.payload.username);
      } catch (err) {
        showError('网络错误，请稍后重试');
      } finally {
        submitting = false;
        $('claim-submit-btn').disabled = false;
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
