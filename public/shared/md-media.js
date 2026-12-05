// ========== 第三方视频流白名单解析与 Markdown 媒体纯函数（Node / 浏览器同源） ==========
// 契约：docs/Markdown编辑器整体优化与重构研发方案_20261205.md §5.1–§5.3。
// 零 DOM、零网络、零 SQL；仅做严格 URL 白名单校验、ID 字符集校验、语法解析与附件 UUID 提取。
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.MdMedia = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  var VIDEO_PROVIDERS = {
    bilibili: { label: '哔哩哔哩', shortLabel: 'B站', hostHint: 'bilibili.com' },
    tencent: { label: '腾讯视频', shortLabel: '腾讯视频', hostHint: 'v.qq.com' },
    youku: { label: '优酷视频', shortLabel: '优酷', hostHint: 'v.youku.com' },
    youtube: { label: 'YouTube', shortLabel: 'YouTube', hostHint: 'youtube.com' },
  };

  var ALLOWED_EMBED_HOSTS = [
    'https://player.bilibili.com',
    'https://v.qq.com',
    'https://player.youku.com',
    'https://www.youtube-nocookie.com',
  ];

  var BVID_RE = /^BV[0-9A-Za-z]{10}$/;
  var NUMERIC_ID_RE = /^[1-9]\d{0,15}$/;
  var QQ_VID_RE = /^[A-Za-z0-9]{8,24}$/;
  var YOUKU_ID_RE = /^[A-Za-z0-9_=]{8,32}$/;
  var YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var B23_SHORT_RE = /https?:\/\/b23\.tv\/[0-9A-Za-z_-]{4,32}/i;

  function clampNonNegInt(raw, max) {
    if (raw === null || raw === undefined || raw === '') return null;
    var s = String(raw).trim();
    // 支持 YouTube 1m30s / 90s 格式
    var hms = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/i);
    if (hms && (hms[1] || hms[2] || hms[3])) {
      var secs = (parseInt(hms[1] || '0', 10) * 3600)
        + (parseInt(hms[2] || '0', 10) * 60)
        + parseInt(hms[3] || '0', 10);
      if (Number.isFinite(secs) && secs >= 0 && secs <= max) return secs;
    }
    if (!/^\d{1,8}$/.test(s)) return null;
    var n = parseInt(s, 10);
    if (!Number.isFinite(n) || n < 0 || n > max) return null;
    return n;
  }

  function clampPosInt(raw, max) {
    var n = clampNonNegInt(raw, max);
    return n !== null && n >= 1 ? n : null;
  }

  function normalizeInputUrl(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return null;
    if (s.indexOf('//') === 0) s = 'https:' + s;
    var u;
    try { u = new URL(s); } catch (e) { return null; }
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u;
  }

  function buildBilibiliResult(info) {
    var bvid = info.bvid && BVID_RE.test(info.bvid) ? info.bvid : null;
    var aid = !bvid && info.aid && NUMERIC_ID_RE.test(String(info.aid)) ? String(info.aid) : null;
    if (!bvid && !aid) return null;
    var cid = info.cid && NUMERIC_ID_RE.test(String(info.cid)) ? String(info.cid) : null;
    var p = clampPosInt(info.p, 999) || 1;
    var t = clampNonNegInt(info.t, 86400);

    var qs = ['isOutside=true'];
    if (bvid) qs.push('bvid=' + encodeURIComponent(bvid));
    else qs.push('aid=' + encodeURIComponent(aid));
    if (cid) qs.push('cid=' + encodeURIComponent(cid));
    qs.push('p=' + p);
    qs.push('autoplay=0');
    qs.push('danmaku=0');
    qs.push('high_quality=1');
    if (t !== null && t > 0) qs.push('t=' + t);

    var canonical = 'https://www.bilibili.com/video/' + (bvid || ('av' + aid)) + '/';
    var cParams = [];
    if (p > 1) cParams.push('p=' + p);
    if (t !== null && t > 0) cParams.push('t=' + t);
    if (cParams.length) canonical += '?' + cParams.join('&');

    return {
      kind: 'embed',
      provider: 'bilibili',
      providerLabel: VIDEO_PROVIDERS.bilibili.label,
      videoId: bvid || ('av' + aid),
      page: p,
      startSec: t || 0,
      canonicalUrl: canonical,
      watchUrl: canonical,
      embedUrl: 'https://player.bilibili.com/player.html?' + qs.join('&'),
    };
  }

  function parseBilibiliUrl(u) {
    var host = u.hostname.toLowerCase();
    var p = u.searchParams.get('p') || u.searchParams.get('page');
    var t = u.searchParams.get('t');
    var cid = u.searchParams.get('cid');

    if (host === 'player.bilibili.com' && u.pathname === '/player.html') {
      return buildBilibiliResult({
        bvid: u.searchParams.get('bvid'),
        aid: u.searchParams.get('aid'),
        cid: cid,
        p: p,
        t: t,
      });
    }
    if (host === 'www.bilibili.com' || host === 'm.bilibili.com' || host === 'bilibili.com') {
      var bvMatch = u.pathname.match(/^\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/);
      if (bvMatch) {
        return buildBilibiliResult({ bvid: bvMatch[1], cid: cid, p: p, t: t });
      }
      var avMatch = u.pathname.match(/^\/video\/av([1-9]\d{0,15})(?:\/|$)/i);
      if (avMatch) {
        return buildBilibiliResult({ aid: avMatch[1], cid: cid, p: p, t: t });
      }
    }
    return null;
  }

  function parseTencentUrl(u) {
    var host = u.hostname.toLowerCase();
    if (host !== 'v.qq.com') return null;
    var vid = null;
    if (u.pathname === '/txp/iframe/player.html') {
      vid = u.searchParams.get('vid');
    } else {
      var m = u.pathname.match(/^\/x\/(?:cover\/[^/]+|page)\/([A-Za-z0-9]{8,24})\.html$/);
      if (m) vid = m[1];
    }
    if (!vid || !QQ_VID_RE.test(vid)) return null;
    var watchUrl = 'https://v.qq.com/x/page/' + vid + '.html';
    return {
      kind: 'embed',
      provider: 'tencent',
      providerLabel: VIDEO_PROVIDERS.tencent.label,
      videoId: vid,
      page: 1,
      startSec: 0,
      canonicalUrl: watchUrl,
      watchUrl: watchUrl,
      embedUrl: 'https://v.qq.com/txp/iframe/player.html?vid=' + encodeURIComponent(vid) + '&autoplay=0',
    };
  }

  function parseYoukuUrl(u) {
    var host = u.hostname.toLowerCase();
    var id = null;
    if (host === 'v.youku.com') {
      var m = u.pathname.match(/^\/v_show\/id_([A-Za-z0-9_=]{8,32})\.html$/);
      if (m) id = m[1];
    } else if (host === 'player.youku.com') {
      var m2 = u.pathname.match(/^\/embed\/([A-Za-z0-9_=]{8,32})\/?$/);
      if (m2) id = m2[1];
    }
    if (!id || !YOUKU_ID_RE.test(id)) return null;
    var watchUrl = 'https://v.youku.com/v_show/id_' + id + '.html';
    return {
      kind: 'embed',
      provider: 'youku',
      providerLabel: VIDEO_PROVIDERS.youku.label,
      videoId: id,
      page: 1,
      startSec: 0,
      canonicalUrl: watchUrl,
      watchUrl: watchUrl,
      embedUrl: 'https://player.youku.com/embed/' + encodeURIComponent(id).replace(/%3D/g, '='),
    };
  }

  function parseYouTubeUrl(u) {
    var host = u.hostname.toLowerCase();
    var id = null;
    if (host === 'youtu.be') {
      var m = u.pathname.match(/^\/([A-Za-z0-9_-]{11})(?:\/|$)/);
      if (m) id = m[1];
    } else if (host === 'www.youtube.com' || host === 'youtube.com' || host === 'm.youtube.com') {
      if (u.pathname === '/watch') {
        id = u.searchParams.get('v');
      } else {
        var m2 = u.pathname.match(/^\/(?:embed|shorts)\/([A-Za-z0-9_-]{11})(?:\/|$)/);
        if (m2) id = m2[1];
      }
    } else if (host === 'www.youtube-nocookie.com') {
      var m3 = u.pathname.match(/^\/embed\/([A-Za-z0-9_-]{11})(?:\/|$)/);
      if (m3) id = m3[1];
    }
    if (!id || !YT_ID_RE.test(id)) return null;
    var start = clampNonNegInt(u.searchParams.get('start') || u.searchParams.get('t'), 86400);
    var embedUrl = 'https://www.youtube-nocookie.com/embed/' + encodeURIComponent(id) + '?rel=0';
    var watchUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(id);
    if (start !== null && start > 0) {
      embedUrl += '&start=' + start;
      watchUrl += '&t=' + start;
    }
    return {
      kind: 'embed',
      provider: 'youtube',
      providerLabel: VIDEO_PROVIDERS.youtube.label,
      videoId: id,
      page: 1,
      startSec: start || 0,
      canonicalUrl: watchUrl,
      watchUrl: watchUrl,
      embedUrl: embedUrl,
    };
  }

  var ALLOWED_LINK_CARD_HOSTS = {
    'xiaoyuzhoufm.com': '小宇宙播客',
    'www.xiaoyuzhoufm.com': '小宇宙播客',
    'douyin.com': '抖音视频',
    'www.douyin.com': '抖音视频',
    'v.douyin.com': '抖音视频',
    'ixigua.com': '西瓜视频',
    'www.ixigua.com': '西瓜视频',
    'music.163.com': '网易云播客',
    'podcasts.apple.com': 'Apple Podcasts',
  };

  // 解析任意 URL：命中四大白名单平台返 kind:'embed'；命中公开播客/外链白名单返 kind:'link_card'；
  // 仿冒域名（如 bilibili.com.evil.com）、非法协议/主机或恶意构造一律返 null。
  function parseVideoUrl(rawUrl, options) {
    var opts = options || {};
    var u = normalizeInputUrl(rawUrl);
    if (!u) return null;
    var parsed = parseBilibiliUrl(u) || parseTencentUrl(u) || parseYoukuUrl(u) || parseYouTubeUrl(u);
    if (parsed) return parsed;
    if (opts.embedOnly) return null;
    var host = u.hostname.toLowerCase();
    var cardLabel = ALLOWED_LINK_CARD_HOSTS[host];
    if (!cardLabel) return null;
    return {
      kind: 'link_card',
      provider: 'external',
      providerLabel: cardLabel,
      videoId: '',
      page: 1,
      startSec: 0,
      canonicalUrl: u.toString(),
      watchUrl: u.toString(),
      embedUrl: null,
    };
  }

  // 从粘贴的官方 <iframe> HTML 片段提取白名单播放器（绝不保留裸 iframe）
  function extractFromIframeHtml(rawHtml) {
    var s = String(rawHtml == null ? '' : rawHtml).trim();
    if (!/<iframe\b/i.test(s)) return null;
    var m = s.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/i);
    if (!m) return null;
    var src = (m[1] || m[2] || m[3] || '').replace(/&amp;/gi, '&').trim();
    return parseVideoUrl(src, { embedOnly: true });
  }

  // 从分享口令或纯文本中识别 b23.tv 手机短链
  function extractShortVideoUrl(text) {
    var s = String(text == null ? '' : text).trim();
    var m = s.match(B23_SHORT_RE);
    if (!m) return null;
    return m[0].replace(/^http:/i, 'https:');
  }

  function sanitizeVideoTitle(title) {
    return String(title == null ? '' : title)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/"/g, "'")
      .trim()
      .slice(0, 120);
  }

  function formatVideoDirective(url, title) {
    var parsed = parseVideoUrl(url);
    if (!parsed) return '';
    var cleanTitle = sanitizeVideoTitle(title);
    if (cleanTitle) {
      return '@[video](' + parsed.canonicalUrl + ' "' + cleanTitle + '")';
    }
    return '@[video](' + parsed.canonicalUrl + ')';
  }

  // 解析独占一行的 @[video](https://... "可选标题")
  function parseVideoDirectiveLine(line) {
    var s = String(line == null ? '' : line).trim();
    var m = s.match(/^@\[video\]\(\s*(\S+?)(?:\s+"([^"\r\n]*)")?\s*\)$/);
    if (!m) return null;
    var media = parseVideoUrl(m[1]);
    if (!media) return null;
    return {
      raw: s,
      url: m[1],
      title: sanitizeVideoTitle(m[2] || ''),
      media: media,
    };
  }

  // 从 Markdown 正文中提取所有站内受控附件 UUID（去重、保序）
  function extractAttachmentIdsFromMarkdown(md) {
    var text = String(md == null ? '' : md);
    var re = /\/api\/knowledge\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
    var seen = Object.create(null);
    var ids = [];
    var m;
    while ((m = re.exec(text)) !== null) {
      var id = m[1].toLowerCase();
      if (!seen[id] && UUID_RE.test(id)) {
        seen[id] = true;
        ids.push(id);
      }
    }
    return ids;
  }

  return {
    VIDEO_PROVIDERS: VIDEO_PROVIDERS,
    ALLOWED_EMBED_HOSTS: ALLOWED_EMBED_HOSTS,
    parseVideoUrl: parseVideoUrl,
    extractFromIframeHtml: extractFromIframeHtml,
    extractShortVideoUrl: extractShortVideoUrl,
    formatVideoDirective: formatVideoDirective,
    parseVideoDirectiveLine: parseVideoDirectiveLine,
    extractAttachmentIdsFromMarkdown: extractAttachmentIdsFromMarkdown,
    sanitizeVideoTitle: sanitizeVideoTitle,
  };
});
