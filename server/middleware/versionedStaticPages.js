const fs = require('fs');
const path = require('path');

const PAGE_FILES = Object.freeze({
  '/': 'index.html',
  '/index.html': 'index.html',
  '/login.html': 'login.html',
  '/admin.html': 'admin.html',
  // 全部页面统一走 __APP_VERSION__ 替换，静态 ?v= 才不会与发版脱节（2026-10-21 审查 U-2/U-12）
  '/share-knowledge.html': 'share-knowledge.html',
  '/ipo-report.html': 'ipo-report.html',
  '/bond-revision-motive.html': 'bond-revision-motive.html',
  '/classroom.html': 'classroom.html',
  '/join.html': 'join.html',
});

function loadAssetManifest(publicDir) {
  const manifestPath = path.join(publicDir, 'dist', 'manifest.json');
  try {
    if (!fs.existsSync(manifestPath)) return null;
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && parsed.assets ? parsed.assets : null;
  } catch (_) {
    return null;
  }
}

function stripVersionPlaceholderParam(query) {
  if (!query || query[0] !== '?') return query || '';
  const body = query.slice(1);
  const parts = body.split('&').filter(part => part && part !== 'v=__APP_VERSION__');
  return parts.length ? ('?' + parts.join('&')) : '';
}

function rewriteHashedAssets(html, assets) {
  if (!assets) return html;
  return html.replace(/((?:src|href)=["'])([^"']+)(["'])/gi, (full, prefix, url, suffix) => {
    const hashIdx = url.indexOf('#');
    const fragment = hashIdx >= 0 ? url.slice(hashIdx) : '';
    const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
    const qIdx = beforeHash.indexOf('?');
    const rawPath = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
    const query = qIdx >= 0 ? beforeHash.slice(qIdx) : '';
    const normalized = rawPath.startsWith('/') ? rawPath : '/' + rawPath.replace(/^\.\//, '');
    const mapped = assets[normalized];
    if (!mapped) return full;
    const finalPath = rawPath.startsWith('/') ? mapped : mapped.slice(1);
    // Item 08：命中内容哈希清单的产物 URL 由内容哈希决定，移除专用于版本替换的 v=__APP_VERSION__，
    // 保留其他查询参数与片段，确保仅递增应用版本号时未改内容的哈希资源 URL 变化数为 0。
    const cleanedQuery = stripVersionPlaceholderParam(query);
    return `${prefix}${finalPath}${cleanedQuery}${fragment}${suffix}`;
  });
}

function renderAppVersion(html, appVersion, assets = null) {
  return rewriteHashedAssets(html, assets).replaceAll('__APP_VERSION__', encodeURIComponent(String(appVersion)));
}

function versionedStaticPages(publicDir, appVersion) {
  const assets = loadAssetManifest(publicDir);
  return function serveVersionedPage(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const file = PAGE_FILES[req.path];
    if (!file) return next();

    fs.readFile(path.join(publicDir, file), 'utf8', function (error, html) {
      if (error) return next(error.code === 'ENOENT' ? undefined : error);
      res.type('html').send(renderAppVersion(html, appVersion, assets));
    });
  };
}

module.exports = { renderAppVersion, versionedStaticPages };
