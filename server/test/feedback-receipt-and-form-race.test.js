// @test-tier: pure
// F-01/F-02 回归：真实请求客户端 + 真实表单点击，验证有效回执才报成功；无回执保留原稿与提交标识；
// 两批选图交错不超上限；提交期间锁定编辑；旧请求迟到成功/失败不得关闭或改动新身份的新表单。
const assert = require('assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '../..');
const source = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const tick = (ms) => new Promise((r) => setTimeout(r, ms || 10));

function httpResult(status, payload, jsonThrows) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    headers: { get: () => 'application/json' },
    json: async function () {
      if (jsonThrows) throw new SyntaxError('Unexpected token');
      return payload;
    },
    clone: function () { return this; },
  };
}

function boot(responder) {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/?main=knowledge', runScripts: 'outside-only' });
  const w = dom.window;
  const calls = [];
  const perfCalls = [];
  const toasts = [];
  w.username = 'alice';
  w.accountIdentity = 'id-a';
  w.escapeHtml = (s) => String(s);
  w.showToast = (m) => toasts.push(String(m));
  w.SiteTelemetry = { trackPerf: (flow, timings, opts) => { perfCalls.push({ flow, timings, opts }); return {}; } };
  w.fetch = async function (url, opts) {
    calls.push({ url: String(url), opts: opts || {} });
    return responder(String(url), opts || {});
  };
  w.eval(source('public/js/api/client.js'));
  w.eval(source('public/js/presenters/feedback-presenter.js'));
  w.eval(source('public/js/feedback.js'));
  return { dom, w, calls, perfCalls, toasts };
}

function fill(w) {
  w.openFeedbackForm({ source: 'fab' });
  w.document.getElementById('fb-form-title-input').value = '问题标题';
  w.document.getElementById('fb-form-desc').value = '问题描述';
  return w.document.getElementById('fb-submit-form') || w.document.getElementById('fb-form-submit');
}

function clickSubmit(w) {
  const btn = w.document.getElementById('fb-form-submit');
  assert.ok(btn, '表单应有提交按钮');
  btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
}

(async function main() {
  // A1. 有效 201（id + revision）：关闭表单、提示成功、上报耗时、不打开空详情
  {
    const { w, calls, perfCalls, toasts } = boot(() => httpResult(201, { id: 7, revision: 1 }));
    const btn = fill(w);
    clickSubmit(w);
    await tick(30);
    assert.strictEqual(w.document.getElementById('fb-form-overlay'), null, '有效回执才关闭表单');
    assert.ok(toasts.some((t) => t.indexOf('反馈提交成功') >= 0), '有效回执后提示反馈提交成功');
    assert.strictEqual(perfCalls.length, 1, '成功才上报耗时');
    assert.ok(!calls.some((c) => c.url.indexOf('/api/feedback/7') === 0), '悬浮入口成功不打开空详情');
  }

  // A2. 201 但 JSON 损坏 / 204 空响应 / 200 空对象 / id 或 revision 缺失：都只能“结果待确认”
  const pendingCases = [
    ['201 损坏 JSON', () => httpResult(201, null, true)],
    ['204 空响应', () => httpResult(204, null)],
    ['200 空对象', () => httpResult(200, {})],
    ['201 缺 revision', () => httpResult(201, { id: 8 })],
    ['201 空 id', () => httpResult(201, { id: '', revision: 1 })],
    ['201 revision 非法', () => httpResult(201, { id: 8, revision: 0 })],
    ['201 revision 字符串', () => httpResult(201, { id: 8, revision: '1' })],
    ['201 revision 浮点', () => httpResult(201, { id: 8, revision: 1.5 })],
    ['201 id 对象', () => httpResult(201, { id: { value: 8 }, revision: 1 })],
    ['201 id 数组', () => httpResult(201, { id: [8], revision: 1 })],
    ['201 数字 id 为 0', () => httpResult(201, { id: 0, revision: 1 })],
    ['201 字符串 id 为 "0"', () => httpResult(201, { id: '0', revision: 1 })],
    ['201 字符串 id 为 "undefined"', () => httpResult(201, { id: 'undefined', revision: 1 })],
  ];
  for (const [name, responder] of pendingCases) {
    const { w, calls, perfCalls, toasts } = boot(responder);
    fill(w);
    const formBefore = w.feedbackPresenter.state.form;
    const requestIdBefore = formBefore.requestId;
    clickSubmit(w);
    await tick(40);
    const overlay = w.document.getElementById('fb-form-overlay');
    assert.ok(overlay, name + '：无有效回执时必须保留表单和草稿');
    assert.strictEqual(w.document.getElementById('fb-form-title-input').value, '问题标题', name + '：草稿标题不得丢失');
    assert.strictEqual(w.feedbackPresenter.state.form.requestId, requestIdBefore, name + '：必须保留同一创建提交编号');
    assert.strictEqual(w.feedbackPresenter.state.form.submitting, false, name + '：解除提交锁允许核对后重试');
    const notice = w.document.getElementById('fb-form-notice');
    assert.ok(notice && notice.hidden === false && notice.textContent.indexOf('结果待确认') >= 0,
      name + '：必须在表单内标为结果待确认');
    assert.ok(!toasts.some((t) => t.indexOf('已提交') >= 0), name + '：不得提示提交成功');
    assert.strictEqual(perfCalls.length, 0, name + '：不得上报成功耗时');
    assert.ok(!calls.some((c) => /\/api\/feedback\/(undefined|null|NaN)/.test(c.url)), name + '：不得按空 id 打开详情');
  }
  console.log('  ✓ 创建回执四类异常均保留原稿并标为待确认');

  // B. 两批各 2 张图片交错：按预留名额上限只能 3 张
  {
    const { w } = boot(() => httpResult(201, { id: 1, revision: 1 }, true));
    w.openFeedbackForm({ source: 'fab' });
    w.URL.createObjectURL = () => 'blob:mock';
    w.URL.revokeObjectURL = () => {};
    w.Image = class {
      set src(_v) { setTimeout(() => { this.width = 100; this.height = 100; if (this.onload) this.onload(); }, 20); }
      close() {}
    };
    w.HTMLCanvasElement.prototype.getContext = function () { return { drawImage() {} }; };
    w.HTMLCanvasElement.prototype.toBlob = function (cb) { setTimeout(() => cb(new w.Blob(['x'], { type: 'image/webp' })), 15); };
    const input = w.document.getElementById('fb-form-files');
    const file = (name) => new w.File(['data'], name, { type: 'image/png' });
    const fire = (files) => {
      Object.defineProperty(input, 'files', { value: files, configurable: true });
      input.dispatchEvent(new w.Event('change'));
    };
    fire([file('a.png'), file('b.png')]);
    fire([file('c.png'), file('d.png')]);
    await tick(200);
    const form = w.feedbackPresenter.state.form;
    assert.strictEqual(form.files.length, 3, '交错两批选图后不得超过 3 张，实际 ' + form.files.length);
    assert.strictEqual(form.preparing, 0, '选图结束后准备计数归零');
    assert.strictEqual(form.pendingAdds, 0, '预留名额必须全部释放');
  }
  console.log('  ✓ 交错选图预留名额上限 3 张');

  // C. 提交期间锁定输入：正文/标题/类型按钮禁用，失败后恢复可编辑
  {
    let resolveReq = null;
    const { w } = boot(() => new Promise((resolve) => { resolveReq = resolve; }));
    fill(w);
    clickSubmit(w);
    await tick(20);
    assert.strictEqual(w.document.getElementById('fb-form-title-input').disabled, true, '提交中标题必须锁定');
    assert.strictEqual(w.document.getElementById('fb-form-desc').disabled, true, '提交中正文必须锁定');
    const typeBtn = w.document.querySelector('[data-fb-act="pick-type"]');
    assert.ok(typeBtn && typeBtn.disabled === true, '提交中类型按钮必须锁定');
    resolveReq(httpResult(500, { error: '服务错误' }));
    await tick(30);
    assert.strictEqual(w.document.getElementById('fb-form-desc').disabled, false, '失败后必须恢复可编辑');
    assert.ok(w.document.getElementById('fb-form-overlay'), '失败保留表单');
  }
  console.log('  ✓ 提交期间锁定编辑、失败恢复');

  // D. 旧请求迟到成功不得关闭/清空后来切换身份打开的新表单
  {
    let resolveA = null;
    let callCount = 0;
    const { w } = boot(() => {
      callCount++;
      if (callCount === 1) return new Promise((resolve) => { resolveA = resolve; });
      return httpResult(201, { id: 99, revision: 1 });
    });
    fill(w);
    const formA = w.feedbackPresenter.state.form;
    clickSubmit(w);
    await tick(20);
    // 模拟切换登录身份并打开乙的新表单
    w.username = 'bob';
    w.accountIdentity = 'id-b';
    w.openFeedbackForm({ source: 'fab' });
    const formB = w.feedbackPresenter.state.form;
    assert.notStrictEqual(formA, formB, '切换身份后应建立新表单对象');
    w.document.getElementById('fb-form-title-input').value = '乙的新草稿';
    w.document.getElementById('fb-form-desc').value = '乙的正文';
    resolveA(httpResult(201, { id: 7, revision: 1 }));
    await tick(40);
    assert.strictEqual(w.feedbackPresenter.state.form, formB, '甲的回执不得替换乙的表单');
    assert.ok(w.document.getElementById('fb-form-overlay'), '甲迟到回执不得关闭乙的表单');
    assert.strictEqual(w.document.getElementById('fb-form-title-input').value, '乙的新草稿', '乙的输入不得被清空');
    assert.strictEqual(w.document.getElementById('fb-form-desc').value, '乙的正文');
    assert.strictEqual(formB.submitting, false, '乙的表单不被甲回调锁定');
  }
  console.log('  ✓ 旧请求迟到成功不关闭新表单');

  // E. 编辑/打回无有效回执：同样保留现场并提示待确认，不得沿用创建专属“不重复记录”承诺
  {
    const { w, toasts } = boot(() => httpResult(200, {}));
    w.feedbackOpenEditForm({ feedback: { id: 5, revision: 3, title: '原标题', description: '原描述', type: 'bug', pagePath: '/' } });
    const btn = w.document.getElementById('fb-form-submit');
    btn.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
    await tick(40);
    const notice = w.document.getElementById('fb-form-notice');
    assert.ok(w.document.getElementById('fb-form-overlay'), '编辑无回执必须保留表单');
    assert.ok(notice && notice.hidden === false && notice.textContent.indexOf('保存结果待确认') >= 0, '编辑必须提示保存结果待确认');
    assert.ok(notice.textContent.indexOf('不会重复记录') < 0 && notice.textContent.indexOf('提交编号') < 0,
      '编辑/打回不得沿用创建专属的幂等承诺');
    assert.ok(!toasts.some((t) => t.indexOf('已保存') >= 0), '编辑无回执不得提示已保存');
  }
  console.log('  ✓ 编辑无回执待确认且不套用创建幂等文案');

  console.log('feedback-receipt-and-form-race: 回执校验、选图名额、提交锁与旧表单隔离通过');
})().catch((err) => { console.error(err && err.stack || err); process.exit(1); });
