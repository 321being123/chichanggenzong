'use strict';

const assert = require('assert');
const path = require('path');
const { appVersion } = require('../../package.json');
const { renderAppVersion, versionedStaticPages } = require('../middleware/versionedStaticPages');

const publicDir = path.join(__dirname, '..', '..', 'public');
const middleware = versionedStaticPages(publicDir, appVersion);
const nextMiddleware = versionedStaticPages(publicDir, appVersion + '.next');

function requestPage(mw, route) {
  return new Promise((resolve, reject) => {
    const req = { method: 'GET', path: route };
    const res = {
      type(value) { this.contentType = value; return this; },
      send(body) { resolve({ contentType: this.contentType, body }); },
    };
    mw(req, res, reject);
  });
}

(async () => {
  for (const route of ['/', '/index.html', '/login.html', '/admin.html']) {
    const response = await requestPage(middleware, route);
    assert.strictEqual(response.contentType, 'html', `${route} 应返回 HTML`);
    assert(!response.body.includes('__APP_VERSION__'), `${route} 不得把版本占位符发给浏览器`);
    // Item 08：命中内容哈希的产物不再附带 v=__APP_VERSION__，仅改版本号时未改内容的哈希 URL 变化数为 0
    assert(!/dist\/assets\/[^"']*[?&]v=/.test(response.body), `${route} 已内容哈希产物不得再拼接 ?v=appVersion`);
    const nextResp = await requestPage(nextMiddleware, route);
    const hashedUrlsA = (response.body.match(/dist\/assets\/[^"']+/g) || []).sort();
    const hashedUrlsB = (nextResp.body.match(/dist\/assets\/[^"']+/g) || []).sort();
    assert.ok(hashedUrlsA.length > 0, `${route} 应存在内容哈希产物`);
    assert.deepStrictEqual(hashedUrlsA, hashedUrlsB, `${route} 仅版本号变化时未改内容的哈希地址变化数必须为 0`);
    if (route === '/' || route === '/index.html') {
      assert(response.body.includes(`?v=${appVersion}`), `${route} 未哈希/vendor 资源必须自动跟随 appVersion`);
      assert(/(?:dist\/assets\/)js\/bond-analysis\.[0-9a-f]{8}\.js["']/.test(response.body),
        '已内容哈希的产物 URL 不得再拼接 ?v=appVersion');
    }
  }
  // 保留其他查询参数与片段，只剔除 v=__APP_VERSION__；未命中清单的 vendor 资源仍保留 v=appVersion
  const custom = renderAppVersion(
    '<script src="/js/app.js?v=__APP_VERSION__&mode=1#sec"></script><script src="/vendor/chart.js?v=__APP_VERSION__"></script>',
    '1.0.0',
    { '/js/app.js': '/dist/assets/js/app.12345678.js' }
  );
  assert.strictEqual(
    custom,
    '<script src="/dist/assets/js/app.12345678.js?mode=1#sec"></script><script src="/vendor/chart.js?v=1.0.0"></script>'
  );
  console.log('versioned static pages tests passed');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
