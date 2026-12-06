'use strict';

/**
 * 回归测试设计规范与自动质量门禁自测（红绿破坏性验证）
 *
 * 验证：
 *  1. 仓库当前状态通过 `scripts/check-regression-quality.js`；
 *  2. 破坏性反例 A：新增纯 `fs.readFileSync` 正则伪测试文件时，门禁必红；
 *  3. 破坏性反例 B：前端调用 `client.js` 不存在的方法（如 `siteApi.patchJson`）或裸传 `body: { a: 1 }` 时，门禁必红；
 *  4. 破坏性反例 C：`regression-harness.js` 的 `selectOption` 在点击 `<select>` 误触发销毁节点时必红，
 *     `assertSettledUI` 在遗留「正在读取...」、`[hidden]` 被 `display:flex` 覆盖或渲染出 `[object HTMLDivElement]`/`[object Object]` 时必红；
 *  5. 破坏性反例 D：前端向 `openAdminModal` 传入 DOM 节点或按钮对象数组（`#217` 根因）、或向 `projectModal` 传入未支持字段 `content` 时，
 *     `check-regression-quality` 的 `SHARED_MODAL_CONTRACT` 门禁必红，改为合规 HTML 字符串与 `buildContent` 后必绿。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { auditRegressionQuality } = require('../../scripts/check-regression-quality');
const { bootFrontendEnv, userEvents, assertSettledUI } = require('./helpers/regression-harness');

const ROOT = path.resolve(__dirname, '..', '..');

let pass = 0;
let fail = 0;

async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('  ✓ ' + name);
  } catch (err) {
    fail += 1;
    console.error('  ✗ ' + name + ' —— ' + (err && err.message ? err.message : err));
  }
}

function createTempRepoSkeleton() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-std-'));
  fs.mkdirSync(path.join(dir, 'server', 'test'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'public', 'js', 'api'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'governance'), { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, 'public', 'js', 'api', 'client.js'),
    path.join(dir, 'public', 'js', 'api', 'client.js')
  );
  fs.mkdirSync(path.join(dir, 'public', 'shared'), { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, 'public', 'shared', 'dialog.js'),
    path.join(dir, 'public', 'shared', 'dialog.js')
  );
  fs.writeFileSync(
    path.join(dir, 'governance', 'regression-static-test-baseline.json'),
    JSON.stringify({ allowedStaticOnlyTests: ['legacy-static.test.js'] }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'server', 'test', 'legacy-static.test.js'),
    "const fs = require('fs'); const s = fs.readFileSync('a.js', 'utf8'); if (!s) process.exit(1);\n",
    'utf8'
  );
  return dir;
}

(async () => {
  console.log('--- 回归测试规范与自动质量门禁自测 ---');

  await check('真实仓库当前通过 check-regression-quality 门禁', () => {
    const res = auditRegressionQuality({ rootDir: ROOT });
    assert.strictEqual(res.ok, true, res.errors.join('\n'));
  });

  await check('反例 A：新增纯 readFileSync 源码正则伪回归测试必须被门禁拦截', () => {
    const tmp = createTempRepoSkeleton();
    try {
      fs.writeFileSync(
        path.join(tmp, 'server', 'test', 'fake-feedback-grep.test.js'),
        "const fs = require('fs');\nconst assert = require('assert');\nassert.match(fs.readFileSync('x.js','utf8'), /foo/);\n",
        'utf8'
      );
      const bad = auditRegressionQuality({ rootDir: tmp });
      assert.strictEqual(bad.ok, false, '纯正则伪测试必须失败');
      assert.ok(bad.errors.some((e) => e.includes('NO_NEW_GREP_ONLY_TEST') && e.includes('fake-feedback-grep.test.js')));

      // 升级为真实模块/底座调用后立即变绿
      fs.writeFileSync(
        path.join(tmp, 'server', 'test', 'fake-feedback-grep.test.js'),
        "const { bootFrontendEnv } = require('./helpers/regression-harness');\nconst fs = require('fs');\nfs.readFileSync('package.json', 'utf8').catch;\n",
        'utf8'
      );
      const good = auditRegressionQuality({ rootDir: tmp });
      assert.strictEqual(good.ok, true, good.errors.join('\n'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await check('反例 B：前端调用未导出的 siteApi 方法或裸传对象字面量 body 必须被门禁拦截', () => {
    const tmp = createTempRepoSkeleton();
    try {
      fs.writeFileSync(
        path.join(tmp, 'public', 'js', 'bad-page.js'),
        [
          "window.siteApi.nonExistentPatch('/api/x', { a: 1 });",
          "window.siteApi.request('/api/y', { method: 'PATCH', body: { expectedVersion: 1 } });",
        ].join('\n'),
        'utf8'
      );
      const bad = auditRegressionQuality({ rootDir: tmp });
      assert.strictEqual(bad.ok, false);
      assert.ok(bad.errors.some((e) => e.includes('SITE_API_METHOD_CONTRACT') && e.includes('nonExistentPatch')));
      assert.ok(bad.errors.some((e) => e.includes('SITE_API_BODY_SERIALIZATION')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await check('反例 C：regression-harness 必须抓出 <select> 点击重绘销毁、残留加载态与 [hidden] 样式覆盖', () => {
    const env = bootFrontendEnv({
      rootDir: ROOT,
      loadStyles: false,
      html: [
        '<style>.broken-flex { display: flex; }</style>',
        '<div id="host"><select id="sel"><option value="a">A</option><option value="b">B</option></select></div>',
        '<div id="status">正在读取数据...</div>',
        '<div id="tabs" class="broken-flex" hidden></div>',
      ].join(''),
    });
    try {
      // 模拟 #197 缺陷：点击 select 时父容器直接 innerHTML 重绘销毁原节点
      const sel = env.document.getElementById('sel');
      sel.addEventListener('click', () => {
        env.document.getElementById('host').innerHTML = '<select id="sel"><option value="a">A</option></select>';
      });
      assert.throws(
        () => userEvents.selectOption(env.window, sel, 'b'),
        /点击展开 <select> 时不得重绘销毁该下拉节点/,
        '必须捕获 #197 类点击重绘缺陷'
      );

      // 模拟 #195 缺陷：状态栏残留加载文案
      assert.throws(
        () => assertSettledUI(env, { statusSelectors: ['#status'], checkHiddenComputed: false }),
        /仍残留加载中文案/,
        '必须捕获 #195 类状态栏未清空缺陷'
      );

      // 模拟 #205 缺陷：无全局 [hidden] !important 时 .broken-flex 覆盖 hidden
      assert.throws(
        () => assertSettledUI(env, { checkHiddenComputed: true }),
        /计算 display 为 "flex"/,
        '必须捕获 #205 类 [hidden] 被覆盖缺陷'
      );

      // 模拟 #217 缺陷：向 innerHTML 传入 DOM 节点或对象数组渲染出 [object HTMLDivElement] / [object Object]
      const broken = env.document.createElement('div');
      broken.id = 'modal-body';
      broken.textContent = '[object HTMLDivElement]';
      env.document.body.appendChild(broken);
      assert.throws(
        () => assertSettledUI(env, { checkHiddenComputed: false }),
        /非法对象序列化文本.*\[object HTMLDivElement\]/,
        '必须捕获 #217 类 [object HTMLDivElement] 渲染灾难'
      );
      broken.textContent = '正常表单内容';
      assertSettledUI(env, { checkHiddenComputed: false });
    } finally {
      env.close();
    }
  });

  await check('反例 D：openAdminModal 误传 DOM/数组（#217 根因）与 projectModal 错键必须被 SHARED_MODAL_CONTRACT 拦截', () => {
    const tmp = createTempRepoSkeleton();
    try {
      fs.writeFileSync(
        path.join(tmp, 'public', 'js', 'bad-modal.js'),
        [
          'function openBad() {',
          '  var wrap = document.createElement("div");',
          '  window.openAdminModal("新建课程", wrap, [{ label: "创建", onClick: function () {} }]);',
          '  window.projectModal({ title: "预览", content: wrap, hideCancel: true });',
          '}',
        ].join('\n'),
        'utf8'
      );
      const bad = auditRegressionQuality({ rootDir: tmp });
      assert.strictEqual(bad.ok, false, '错误弹窗传参必须失败');
      assert.ok(bad.errors.some((e) => e.includes('SHARED_MODAL_CONTRACT') && e.includes('第 2 参数 bodyHtml')), '必须拦截 DOM 节点传给 bodyHtml');
      assert.ok(bad.errors.some((e) => e.includes('SHARED_MODAL_CONTRACT') && e.includes('第 3 参数 actionsHtml')), '必须拦截数组传给 actionsHtml');
      assert.ok(bad.errors.some((e) => e.includes('SHARED_MODAL_CONTRACT') && e.includes('未支持的字段 "content"')), '必须拦截 projectModal 错键 content');

      // 改为合规 HTML 字符串与 buildContent 后立即转绿
      fs.writeFileSync(
        path.join(tmp, 'public', 'js', 'bad-modal.js'),
        [
          'function openGood() {',
          '  var wrap = document.createElement("div");',
          '  window.openAdminModal("新建课程", "<div><input id=\\"m-title\\"></div>", "<button data-act=\\"closeAdminModal\\">取消</button>", { wide: true });',
          '  window.projectModal({ title: "预览", wide: true, buildContent: function (b) { b.appendChild(wrap); }, hideCancel: true });',
          '}',
        ].join('\n'),
        'utf8'
      );
      const good = auditRegressionQuality({ rootDir: tmp });
      assert.strictEqual(good.ok, true, good.errors.join('\n'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  console.log(`\nregression-test-standard: ${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
