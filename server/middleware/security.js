// ========== 安全相关中间件（原 server.js 中的 CSRF / 安全响应头 / 未登录跳转） ==========
const { ALLOWED_HOSTS } = require('../config');

// 公开首页允许未登录访问；只有管理后台仍强制跳转登录。
function redirectUnauthenticated(req, res, next) {
  // 后台及沙盘课堂需回跳参数，避免登录后落回前台（扫码进场需回到对应 ?code=...）
  if ((req.path === '/admin.html' || req.path === '/classroom.html') && !req.session.user) {
    return res.redirect('/login.html?redirect=' + encodeURIComponent(req.originalUrl || req.path));
  }
  next();
}

function isAllowedOrigin(origin) {
  if (!origin) return false;
  let u;
  try { u = new URL(origin); } catch (e) { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return ALLOWED_HOSTS.some(a => a.host === u.hostname && (a.port === null || a.port === port));
}

// CSRF 防护：仅允许指定来源；同源 Referer 放行，否则写请求必须有白名单内的 Origin。
// 例外：/api/open/* 为独立 Bearer 密钥开放接口，禁止读取浏览器 Cookie 会话，
// 仅当显式携带 Authorization: Bearer 头时放行（浏览器不会自动附带 Bearer，无 CSRF 攻击面）。
function csrfMiddleware(req, res, next) {
  // 所有可能改变状态的 HTTP 方法都必须经过来源检查；PATCH 不能遗漏。
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const reqPath = String(req.path || '');
    const authHeader = String((req.headers && req.headers.authorization) || '').trim();
    if (reqPath.startsWith('/api/open/') && /^Bearer\s+\S+/i.test(authHeader)) {
      return next();
    }
    const origin = req.headers['origin'];
    const referer = req.headers['referer'];
    // 同源（无 Origin 但 Referer 指向本机）放行；否则写请求必须有白名单内的 Origin
    if (!origin) {
      if (referer) {
        try {
          const u = new URL(referer);
          if (u.host === req.get('host')) return next();
        } catch (e) {}
      }
      return res.status(403).json({ error: '请求来源被拒绝' });
    }
    if (!isAllowedOrigin(origin)) return res.status(403).json({ error: '请求来源被拒绝' });
  }
  next();
}

// ========== 安全响应头（类 helmet 核心头，无额外依赖） ==========
// 静态 HTML 的内联脚本/样式使用构建时哈希；内联事件/内联样式已全部
// 转为 data-act 事件委托（shared/ui-actions.js）与 data-style→CSSOM，
// style-src-attr/script-src-attr 不再需要 unsafe-inline（审查 U-15d）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function inlineHashes(tag) {
  const dir = path.join(__dirname, '..', '..', 'public');
  const hashes = new Set();
  for (const file of ['index.html', 'login.html', 'admin.html', 'ipo-report.html', 'share-knowledge.html']) {
    let html;
    try { html = fs.readFileSync(path.join(dir, file), 'utf8'); } catch (_) { continue; }
    const re = new RegExp(`<${tag}\\b(?![^>]*\\bsrc=)[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
    let match;
    while ((match = re.exec(html))) {
      // 浏览器解析 HTML 时会把 CRLF/CR 统一为 LF；哈希也必须按同一口径计算。
      const normalizedContent = match[1].replace(/\r\n?/g, '\n');
      hashes.add(`'sha256-${crypto.createHash('sha256').update(normalizedContent, 'utf8').digest('base64')}'`);
    }
  }
  return [...hashes];
}

const CSP_INLINE_SCRIPT_HASHES = inlineHashes('script');
const CSP_INLINE_STYLE_HASHES = inlineHashes('style');

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  // 仅 HTTPS 时下发 HSTS（与 Cookie secure:auto 配合）
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  const scriptSources = ["'self'", ...CSP_INLINE_SCRIPT_HASHES].join(' ');
  const styleSources = ["'self'", ...CSP_INLINE_STYLE_HASHES].join(' ');
  const csp = [
    "default-src 'self'",
    "base-uri 'self'",
    `script-src ${scriptSources}`,
    "script-src-attr 'none'",
    `style-src ${styleSources}`,
    "style-src-attr 'none'",
    // blob: 供反馈表单本地预览（URL.createObjectURL）使用，不放开外部来源
    "img-src 'self' data: blob: https:",
    // 第三方视频流最小白名单（B站/腾讯视频/优酷/YouTube 无痕域）+ 本机受控 10s 音频分片 MSE/HLS（仅同源与 blob:）
    "media-src 'self' blob:",
    "frame-src 'self' https://player.bilibili.com https://v.qq.com https://player.youku.com https://www.youtube-nocookie.com",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; ');
  res.setHeader('Content-Security-Policy', csp);
  next();
}

module.exports = { redirectUnauthenticated, isAllowedOrigin, csrfMiddleware, securityHeaders, CSP_INLINE_SCRIPT_HASHES, CSP_INLINE_STYLE_HASHES };
