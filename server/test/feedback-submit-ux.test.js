// @test-tier: pure
// 反馈提交体验（12.2）：选图准备中禁提交、提交锁定与真实阶段、超时结果待确认且沿用同一提交编号不重复下单。
const assert = require('assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '../..');
function source(file) { return fs.readFileSync(path.join(root, file), 'utf8'); }

function boot() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/?main=knowledge', runScripts: 'outside-only' });
  const w = dom.window;
  const calls = [];
  const perfCalls = [];
  w.username = 'alice';
  w.escapeHtml = (s) => String(s);
  w.SiteTelemetry = {
    trackPerf: function (flow, timings, options) { perfCalls.push({ flow: flow, timings: timings, options: options }); return { flow: flow }; },
  };
  w.__nextRequest = () => Promise.resolve({ ok: true, status: 201, payload: { id: 1, revision: 1 } });
  w.siteApi = {
    request: function (url, options) {
      calls.push({ url: url, options: options });
      return w.__nextRequest(url, options);
    },
  };
  w.eval(source('public/js/presenters/feedback-presenter.js'));
  w.eval(source('public/js/feedback.js'));
  return { dom: dom, w: w, calls: calls, perfCalls: perfCalls };
}

function openAndFill(w) {
  w.openFeedbackForm({ source: 'fab' });
  const doc = w.document;
  doc.getElementById('fb-form-title-input').value = '问题标题';
  doc.getElementById('fb-form-desc').value = '问题描述';
  return doc;
}

(async function main() {
  // A. 表单包含准备状态与提示容器；准备中按钮禁用并显示真实状态
  {
    const { w } = boot();
    const doc = openAndFill(w);
    assert.ok(doc.getElementById('fb-img-status'), '选图准备状态元素必须存在');
    assert.ok(doc.getElementById('fb-form-notice'), '提交结果提示元素必须存在');
    const form = w.feedbackPresenter.state.form;
    assert.strictEqual(w.feedbackIsPreparing(), false);
    form.preparing = 1;
    assert.strictEqual(w.feedbackIsPreparing(), true);
    w.feedbackEndSubmit(form);
    const btn = doc.getElementById('fb-form-submit');
    assert.strictEqual(btn.disabled, true, '图片准备中必须禁止提交');
    assert.ok(btn.textContent.indexOf('准备中') >= 0, '按钮必须显示图片准备中');
    form.preparing = 0;
    w.feedbackEndSubmit(form);
    assert.strictEqual(btn.disabled, false, '准备完成后解除禁用');
    assert.strictEqual(btn.textContent, '提交');
  }

  // B. 准备中点击提交：不发请求，只提示等待
  {
    const { w, calls } = boot();
    const doc = openAndFill(w);
    w.feedbackPresenter.state.form.preparing = 1;
    await w.feedbackPresenter.submitForm();
    assert.strictEqual(calls.length, 0, '图片准备中不得发出提交请求');
    const fallback = doc.getElementById('fb-toast-fallback');
    assert.ok(fallback && fallback.textContent.indexOf('准备中') >= 0, '必须提示图片还在准备中');
  }

  // C. 提交中锁定并显示真实阶段；超时保留表单、结果待确认、同一提交编号重试不重复下单
  {
    const { w, calls, perfCalls } = boot();
    const doc = openAndFill(w);
    let resolveFirst = null;
    w.__nextRequest = function () { return new Promise(function (resolve) { resolveFirst = resolve; }); };
    const pending = w.feedbackPresenter.submitForm();
    await Promise.resolve();
    assert.strictEqual(calls.length, 1, '点击提交必须立即发出请求');
    const btn = doc.getElementById('fb-form-submit');
    assert.strictEqual(btn.disabled, true, '提交中必须锁定按钮');
    assert.strictEqual(btn.textContent, '正在发送…', '提交阶段必须显示真实动作而非伪造百分比');
    const form = w.feedbackPresenter.state.form;
    const firstRequestId = form.requestId;
    assert.ok(firstRequestId, '表单必须冻结提交编号');
    resolveFirst({ ok: false, status: 0, timedOut: true, errorCode: 'TIMEOUT', payload: null });
    await pending;
    assert.ok(w.document.getElementById('fb-form-overlay'), '超时后必须保留表单，不丢弃用户输入');
    assert.strictEqual(form.submitting, false, '超时后解除提交锁');
    assert.strictEqual(btn.disabled, false, '超时后允许用户决定是否重试');
    const notice = doc.getElementById('fb-form-notice');
    assert.strictEqual(notice.hidden, false, '必须在表单内显示结果待确认提示');
    assert.ok(notice.textContent.indexOf('结果待确认') >= 0, '超时提示必须说明结果待确认');
    assert.ok(notice.textContent.indexOf('不会重复记录') >= 0, '提示必须说明重试沿用同一编号不重复记录');

    // 用户选择重试：沿用同一提交编号（幂等键），成功后才关闭表单
    w.__nextRequest = function () { return Promise.resolve({ ok: true, status: 201, payload: { id: 9, revision: 1 } }); };
    await w.feedbackPresenter.submitForm();
    assert.strictEqual(calls.length, 2, '重试应发出第二次请求');
    const retryBody = calls[1].options && calls[1].options.body;
    assert.ok(retryBody && typeof retryBody.get === 'function', '新反馈必须以 multipart 提交');
    assert.strictEqual(retryBody.get('clientRequestId'), firstRequestId, '重试必须沿用同一提交编号，不得更换导致重复记录');
    assert.strictEqual(w.document.getElementById('fb-form-overlay'), null, '提交成功后才关闭并清空表单');
    assert.strictEqual(perfCalls.length, 1, '提交成功应上报一条客户端分档耗时');
    assert.strictEqual(perfCalls[0].flow, 'feedback_submit');
    assert.strictEqual(typeof perfCalls[0].timings.click_to_request, 'number', '点击到发出耗时应为数值交给遥测分档');
    assert.strictEqual(typeof perfCalls[0].timings.request_to_response, 'number', '请求到响应耗时应为数值交给遥测分档');
    assert.strictEqual(typeof perfCalls[0].timings.response_to_render, 'number', '响应到界面确认耗时应为数值交给遥测分档');
    assert.strictEqual(perfCalls[0].options.page_key, 'feedback.list');
    assert.strictEqual(perfCalls[0].options.entry, 'fab', '悬浮入口与栏目入口需区分');
  }

  console.log('feedback-submit-ux: 图片准备锁定、提交阶段、超时待确认与幂等重试通过');
})().catch(function (err) {
  console.error(err);
  process.exit(1);
});
