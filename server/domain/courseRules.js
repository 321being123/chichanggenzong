// ========== 在线课程与作业批改领域纯规则层（2026-12-06） ==========
// 契约：docs/在线课程与作业批改研发方案_20261205.md §3.2、§5、§6.2。
// 职责：0 SQL、0 网络、0 DOM；统一承载 B站视频输入解析与白名单拼装、
// 6 项访问裁决纯函数（正文、附件、工作台、通知 100% 同源）、附件引用提取与摘要脱敏。
'use strict';

const crypto = require('crypto');

const BVID_RE = /^BV[0-9A-Za-z]{10}$/;
const BILIBILI_ALLOWED_HOSTS = new Set([
  'www.bilibili.com',
  'bilibili.com',
  'm.bilibili.com',
  'player.bilibili.com',
]);

const ACCESS_LEVELS = new Set(['public', 'login', 'paid_member', 'enrolled_only']);
const ENTITY_STATUSES = new Set(['draft', 'published', 'archived']);
const ASSIGNMENT_MODES = new Set(['none', 'optional', 'required']);
const SUBMISSION_STATES = new Set(['open', 'closed']);
const PEER_SHARE_STATES = new Set(['private', 'shared']);
const REVIEW_RESULTS = new Set(['excellent', 'pass', 'needs_revision']);
const STAFF_ROLES = new Set(['manager', 'grader']);

function createRuleError(status, message, code, extra) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function actorSubjectId(actor) {
  if (!actor) return '';
  return String(actor.subject_identity || actor.subjectId || actor.subject_id || '').trim().toLowerCase();
}

function actorHasPerm(actor, perm) {
  if (!actor) return false;
  const list = actor.grantedPermissions;
  if (list instanceof Set) return list.has(perm);
  if (Array.isArray(list)) return list.indexOf(perm) >= 0;
  return false;
}

function isLoggedInActor(actor) {
  return !!(actor && actorSubjectId(actor));
}

// ---------- 1. B站视频多格式输入解析与白名单 URL 拼装 ----------
// 支持：
// 1) 空值 -> { bvid: null, page: 1, startSec: 0 }（纯图文导读/作业课）
// 2) 纯 BV 号（如 BV1GJ411x7h7）
// 3) B站网页链接（https://www.bilibili.com/video/BV1GJ411x7h7/?p=3&t=45）
// 4) B站复制的 <iframe> 代码（<iframe src="//player.bilibili.com/player.html?...&bvid=BV1GJ411x7h7&p=2&t=30">）
// 拒绝：仅含 aid/av 号无 bvid、未解析 b23.tv 短链、任意非 B站域名 URL 或恶意 HTML。
function parsePositiveIntInRange(raw, fallback, min, max, label) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw createRuleError(400, `${label}必须为 ${min} 到 ${max} 之间的整数`, 'invalid_video_param');
  }
  return n;
}

function parseStartSeconds(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Math.floor(Number(s));
    if (n >= 0 && n <= 86400) return n;
  }
  // 兼容 1m30s / 2h3m4s 形式
  const hms = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
  if (hms && (hms[1] || hms[2] || hms[3])) {
    const total = (Number(hms[1] || 0) * 3600) + (Number(hms[2] || 0) * 60) + Number(hms[3] || 0);
    if (total >= 0 && total <= 86400) return total;
  }
  throw createRuleError(400, '起播秒数格式无效（应为 0–86400 的非负整数）', 'invalid_video_param');
}

function parseBilibiliVideoInput(rawInput, overrides = {}) {
  const text = String(rawInput == null ? '' : rawInput).trim();
  if (!text) {
    return {
      bvid: null,
      page: parsePositiveIntInRange(overrides.videoPage ?? overrides.page, 1, 1, 500, '分 P 序号'),
      startSec: parseStartSeconds(overrides.videoStartSec ?? overrides.startSec, 0),
    };
  }

  let bvid = null;
  let extractedPage = 1;
  let extractedStartSec = 0;

  if (BVID_RE.test(text)) {
    bvid = text;
  } else {
    let urlCandidate = text;
    // 允许解析 <iframe ... src="...">，仅提取白名单 B 站域名的 src，不保留任何 HTML
    if (/^<iframe\b/i.test(text)) {
      const srcMatch = text.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
      if (!srcMatch) {
        throw createRuleError(400, '无法从 iframe 代码中识别有效的 B站播放器地址', 'invalid_bilibili_video');
      }
      urlCandidate = (srcMatch[1] || srcMatch[2] || srcMatch[3] || '').trim().replace(/&amp;/gi, '&');
    } else if (/[<>]/.test(text)) {
      throw createRuleError(400, '仅支持粘贴纯 BV 号、B站视频链接或官方 B站 iframe 嵌入代码', 'invalid_bilibili_video');
    }

    if (urlCandidate.startsWith('//')) {
      urlCandidate = 'https:' + urlCandidate;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(urlCandidate);
    } catch (_) {
      throw createRuleError(400, '视频地址格式不正确，请输入合法的 BV 号或 B站链接', 'invalid_bilibili_video');
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw createRuleError(400, '仅支持 http/https 协议的 B站链接', 'invalid_bilibili_video');
    }

    const host = parsedUrl.hostname.toLowerCase();
    if (!BILIBILI_ALLOWED_HOSTS.has(host)) {
      throw createRuleError(400, '仅支持 B站官方域名（bilibili.com / player.bilibili.com），请勿传入短链或第三方地址', 'invalid_bilibili_host');
    }

    if (host === 'player.bilibili.com') {
      if (!/^\/player\.html$/i.test(parsedUrl.pathname)) {
        throw createRuleError(400, '非法的 B站播放器路径', 'invalid_bilibili_video');
      }
      const qBvid = String(parsedUrl.searchParams.get('bvid') || '').trim();
      if (!BVID_RE.test(qBvid)) {
        throw createRuleError(400, 'B站嵌入代码缺少有效的 BV 号（不支持仅含 aid/av 号的链接）', 'missing_bvid');
      }
      bvid = qBvid;
      const pRaw = parsedUrl.searchParams.get('p') || parsedUrl.searchParams.get('page');
      const tRaw = parsedUrl.searchParams.get('t');
      if (pRaw) extractedPage = parsePositiveIntInRange(pRaw, 1, 1, 500, '分 P 序号');
      if (tRaw) extractedStartSec = parseStartSeconds(tRaw, 0);
    } else {
      // www.bilibili.com / m.bilibili.com / bilibili.com
      const pathMatch = parsedUrl.pathname.match(/\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/);
      if (!pathMatch) {
        throw createRuleError(400, 'B站链接缺少有效的 BV 号（不支持仅含 av 号、列表页或短链）', 'missing_bvid');
      }
      bvid = pathMatch[1];
      const pRaw = parsedUrl.searchParams.get('p');
      const tRaw = parsedUrl.searchParams.get('t');
      if (pRaw) extractedPage = parsePositiveIntInRange(pRaw, 1, 1, 500, '分 P 序号');
      if (tRaw) extractedStartSec = parseStartSeconds(tRaw, 0);
    }
  }

  if (!bvid || !BVID_RE.test(bvid)) {
    throw createRuleError(400, '无效的 B站 BV 号', 'invalid_bvid');
  }

  const finalPage = (overrides.videoPage !== undefined && overrides.videoPage !== null && overrides.videoPage !== '')
    ? parsePositiveIntInRange(overrides.videoPage, extractedPage, 1, 500, '分 P 序号')
    : (overrides.page !== undefined && overrides.page !== null && overrides.page !== ''
      ? parsePositiveIntInRange(overrides.page, extractedPage, 1, 500, '分 P 序号')
      : extractedPage);

  const finalStartSec = (overrides.videoStartSec !== undefined && overrides.videoStartSec !== null && overrides.videoStartSec !== '')
    ? parseStartSeconds(overrides.videoStartSec, extractedStartSec)
    : (overrides.startSec !== undefined && overrides.startSec !== null && overrides.startSec !== ''
      ? parseStartSeconds(overrides.startSec, extractedStartSec)
      : extractedStartSec);

  return {
    bvid,
    page: finalPage,
    startSec: finalStartSec,
  };
}

function buildBilibiliEmbedUrl(video) {
  if (!video || !video.bvid || !BVID_RE.test(video.bvid)) return null;
  const page = Number.isInteger(Number(video.page)) && Number(video.page) >= 1 ? Number(video.page) : 1;
  const startSec = Number.isInteger(Number(video.startSec)) && Number(video.startSec) > 0 ? Number(video.startSec) : 0;
  return 'https://player.bilibili.com/player.html?bvid=' + encodeURIComponent(video.bvid)
    + '&p=' + page
    + '&autoplay=0&danmaku=0'
    + (startSec > 0 ? '&t=' + startSec : '');
}

function formatVideoDuration(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0 || n > 86400 * 7) return '';
  const total = Math.round(n);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function extractBilibiliPagelistDuration(payload, targetPage = 1) {
  if (!payload || Number(payload.code) !== 0 || !Array.isArray(payload.data) || !payload.data.length) {
    return { ok: false, durationSec: null, durationLabel: '', partTitle: '', pageCount: 0 };
  }
  const wantPage = Number.isInteger(Number(targetPage)) && Number(targetPage) >= 1 ? Number(targetPage) : 1;
  const pages = payload.data;
  let matched = pages.find((item) => item && Number(item.page) === wantPage);
  if (!matched && pages.length === 1 && wantPage === 1) {
    matched = pages[0];
  }
  if (!matched) {
    return { ok: false, durationSec: null, durationLabel: '', partTitle: '', pageCount: pages.length };
  }
  const sec = Number(matched.duration);
  const label = formatVideoDuration(sec);
  if (!label) {
    return { ok: false, durationSec: null, durationLabel: '', partTitle: String(matched.part || '').trim(), pageCount: pages.length };
  }
  return {
    ok: true,
    durationSec: Math.round(sec),
    durationLabel: label,
    partTitle: String(matched.part || '').trim(),
    pageCount: pages.length,
  };
}

function buildBilibiliWatchUrl(video) {
  if (!video || !video.bvid || !BVID_RE.test(video.bvid)) return null;
  const page = Number.isInteger(Number(video.page)) && Number(video.page) >= 1 ? Number(video.page) : 1;
  const startSec = Number.isInteger(Number(video.startSec)) && Number(video.startSec) > 0 ? Number(video.startSec) : 0;
  return 'https://www.bilibili.com/video/' + encodeURIComponent(video.bvid)
    + '/?p=' + page
    + (startSec > 0 ? '&t=' + startSec : '');
}

// ---------- 2. 六项统一访问裁决纯函数（§6.2） ----------

// 1) 课程管理权：持有 course.admin_all，或持有 course.manage 且本课 staffRole === 'manager'
function canManageCourse(actor, course, staffRole) {
  if (!isLoggedInActor(actor) || !course) return false;
  if (actorHasPerm(actor, 'course.admin_all')) return true;
  return actorHasPerm(actor, 'course.manage') && staffRole === 'manager';
}

// 2) 课程批改权：持有 course.grade，且（持有 course.admin_all 或本课 staffRole 为 manager/grader）
// 注意：仅有 course.manage 而无 course.grade 一律返回 false！
function canGradeCourse(actor, course, staffRole) {
  if (!isLoggedInActor(actor) || !course) return false;
  if (!actorHasPerm(actor, 'course.grade')) return false;
  if (actorHasPerm(actor, 'course.admin_all')) return true;
  return staffRole === 'manager' || staffRole === 'grader';
}

// 内部助手：是否具备当前有效的正式课程学习资格（不含免费试看）
function hasFormalCourseAccess(actor, course, accessCtx) {
  if (!course || course.status !== 'published') return false;
  const ctx = accessCtx || {};
  const level = course.access_level || course.accessLevel;
  if (level === 'public') return true;
  if (!isLoggedInActor(actor)) return false;
  if (level === 'login') return true;
  if (ctx.courseEnrollmentActive === true) return true;
  if (level === 'paid_member' && ctx.paidMemberActive === true) return true;
  return false;
}

// 3) 课时观看与讲义读取权
function canWatchLesson(actor, course, lesson, accessCtx) {
  if (!course || !lesson) return false;
  if (String(lesson.course_id ?? lesson.courseId) !== String(course.id)) return false;
  const ctx = accessCtx || {};
  const staffRole = ctx.staffRole || null;
  if (canManageCourse(actor, course, staffRole)) return true;
  if (canGradeCourse(actor, course, staffRole) && course.status === 'published' && lesson.status === 'published') {
    return true;
  }
  if (course.status !== 'published' || lesson.status !== 'published') return false;
  if (lesson.is_free_preview === true || lesson.isFreePreview === true) return true;
  return hasFormalCourseAccess(actor, course, ctx);
}

// 4) 作业草稿、上传与正式提交权（免费试看不开放交作业；受收件开关与看答案防回流约束）
function canSubmitLessonHomework(actor, course, lesson, homework, accessCtx) {
  if (!isLoggedInActor(actor) || !course || !lesson) return false;
  if (String(lesson.course_id ?? lesson.courseId) !== String(course.id)) return false;
  if (course.status !== 'published' || lesson.status !== 'published') return false;
  const mode = lesson.assignment_mode || lesson.assignmentMode || 'none';
  if (mode !== 'optional' && mode !== 'required') return false;

  const ctx = accessCtx || {};
  // 必须具备正式课程学习资格（排除仅靠 is_free_preview 的未授权用户）
  const staffRole = ctx.staffRole || null;
  const hasFormal = hasFormalCourseAccess(actor, course, ctx)
    || canManageCourse(actor, course, staffRole)
    || canGradeCourse(actor, course, staffRole);
  if (!hasFormal) return false;

  // 若已有作业且已通过，不能再提交新作业（通过即终态）
  if (homework && homework.status === 'passed') return false;

  const submissionState = lesson.submission_state || lesson.submissionState || 'open';
  const allowRevisionAfterClose = Boolean(lesson.allow_revision_after_close ?? lesson.allowRevisionAfterClose);
  const canSubmitUnderWindow = submissionState === 'open'
    || (allowRevisionAfterClose && homework && homework.status === 'needs_revision');
  if (!canSubmitUnderWindow) return false;

  // 看过公开答案后的防回流补交锁
  const hasViewedPeers = ctx.hasViewedPeers === true;
  const allowAfterPeerView = Boolean(homework && (homework.allow_submit_after_peer_view || homework.allowSubmitAfterPeerView));
  if (hasViewedPeers && !allowAfterPeerView) return false;

  return true;
}

// 5) 本人历史作业永久只读回看权（独立于课程/课时归档下架与会员到期）
function canReadOwnHomeworkHistory(actor, homework) {
  if (!isLoggedInActor(actor) || !homework) return false;
  const sub = actorSubjectId(actor);
  const owner = String(homework.student_subject_id || homework.studentSubjectId || '').trim().toLowerCase();
  if (!sub || !owner || sub !== owner) return false;
  const allocated = Number(homework.last_allocated_attempt_no ?? homework.lastAllocatedAttemptNo ?? 0);
  if (allocated >= 1) return true;
  return Boolean(homework.hasDraftEditAccess || homework.status === 'draft');
}

// 6) 完结后同课同学作业互看权（要求课程与课时 published、peer_share_state='shared'、且具备当前有效正式学习资格或教研权限）
function canReadPeerHomeworks(actor, course, lesson, accessCtx) {
  if (!isLoggedInActor(actor) || !course || !lesson) return false;
  if (String(lesson.course_id ?? lesson.courseId) !== String(course.id)) return false;
  if (course.status !== 'published' || lesson.status !== 'published') return false;
  const peerState = lesson.peer_share_state || lesson.peerShareState || 'private';
  if (peerState !== 'shared') return false;
  const ctx = accessCtx || {};
  const staffRole = ctx.staffRole || null;
  if (canManageCourse(actor, course, staffRole) || canGradeCourse(actor, course, staffRole)) {
    return true;
  }
  return hasFormalCourseAccess(actor, course, ctx);
}

// ---------- 3. Markdown 附件引用提取、纯文本摘要、脱敏昵称与哈希 ----------

// 提取形如 /api/courses/attachments/123 的受控附件 ID（去重升序）
function extractCourseAttachmentIds(markdown) {
  const text = String(markdown || '');
  const re = /\/api\/courses\/attachments\/(\d{1,18})(?![0-9])/g;
  const ids = new Set();
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) ids.add(m[1]);
  }
  return Array.from(ids).sort(function (a, b) { return BigInt(a) < BigInt(b) ? -1 : (BigInt(a) > BigInt(b) ? 1 : 0); });
}

function countMarkdownImages(markdown) {
  const text = String(markdown || '');
  const mdImgMatches = text.match(/!\[[^\]]*\]\([^)]+\)/g) || [];
  const attIds = extractCourseAttachmentIds(text);
  return Math.max(mdImgMatches.length, attIds.length);
}

// 互看卡片轻量纯文本摘要（<=150 字，去除图片/链接/代码块标记）
function buildPlainSummary(markdown, maxLen = 150) {
  let text = String(markdown || '');
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/<[^>]+>/g, ' ');
  text = text.replace(/[#>*_`~|-]+/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length <= maxLen) return text;
  return text.slice(0, Math.max(0, maxLen - 1)).trimEnd() + '…';
}

// 脱敏昵称：避免直接暴露原始手机号或完整登录名
function maskDisplayName(nickname, username) {
  const raw = String(nickname || '').trim() || String(username || '').trim();
  if (!raw) return '同课同学';
  if (/^1\d{10}$/.test(raw)) {
    return raw.slice(0, 3) + '****' + raw.slice(-4);
  }
  if (raw.indexOf('@') > 0) {
    const parts = raw.split('@');
    const local = parts[0];
    return (local.length <= 2 ? local[0] + '*' : local.slice(0, 2) + '***') + '@' + parts[1];
  }
  const chars = Array.from(raw);
  if (chars.length <= 1) return chars[0] + '*';
  if (chars.length === 2) return chars[0] + '*';
  if (chars.length <= 4) return chars[0] + '*'.repeat(chars.length - 2) + chars[chars.length - 1];
  return chars[0] + chars[1] + '***' + chars[chars.length - 1];
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value), 'utf8').digest('hex');
}

const DELIVERY_MODES = new Set(['bilibili', 'audio_ppt']);
const MEDIA_PACK_KEY_RE = /^[a-z0-9_-]{8,64}$/;
const COURSE_PACK_SCHEMA_VERSION = 'cunzai-course-pack/v1';

function isNonEmptyTeacherDraft(homework, targetAttemptNo) {
  if (!homework) return false;
  if (Number(homework.teacher_draft_attempt_no) !== Number(targetAttemptNo)) return false;
  const hasMd = String(homework.teacher_draft_md || '').trim().length > 0;
  const hasRes = Boolean(homework.teacher_draft_result);
  return hasMd || hasRes;
}

// ---------- 5. 第三阶段：音频+PPT 课程包校验、盲盒卷分配与随堂题汇总（2026-12-13） ----------

function assignDeterministicVariantKey(subjectId, lessonId, exerciseId, variants) {
  if (!Array.isArray(variants) || !variants.length) return '';
  const keys = variants.map((v) => String(v && v.key || '').trim()).filter(Boolean);
  if (!keys.length) return '';
  const digest = crypto.createHash('sha256')
    .update(`${String(subjectId || '').toLowerCase()}:${String(lessonId || '')}:${String(exerciseId || '')}`)
    .digest();
  const idx = digest.readUInt32BE(0) % keys.length;
  return keys[idx];
}

// 严禁向学员泄露未分配的盲盒变体（防止抓包/DevTools 剧透多套卷）；
// 解析（expected）仅在学员提交本随堂题后下发。
function projectExerciseForStudent(exercise, assignedVariantKey, draftRow) {
  if (!exercise || typeof exercise !== 'object') return null;
  const draft = draftRow || null;
  const answer = (draft && draft.answer_json && typeof draft.answer_json === 'object') ? draft.answer_json : {};
  const submitted = Boolean(draft && draft.submitted_at);
  const base = {
    id: String(exercise.id || ''),
    triggerSec: Number(exercise.triggerSec) || 0,
    slideIndex: Number(exercise.slideIndex) || 1,
    badge: String(exercise.badge || ''),
    title: String(exercise.title || ''),
    type: String(exercise.type || ''),
    prompt: String(exercise.prompt || ''),
    submitted,
    submittedAt: draft ? draft.submitted_at : null,
    answer,
  };
  if (Array.isArray(exercise.securityLinks) && exercise.securityLinks.length) {
    const safeLinks = [];
    for (const item of exercise.securityLinks.slice(0, 8)) {
      if (!item || typeof item !== 'object') continue;
      const code = String(item.code || '').trim().toUpperCase();
      if (!/^[0-9A-Z._-]{2,20}$/.test(code)) continue;
      const label = String(item.label || code).trim().slice(0, 40);
      safeLinks.push({ code, label });
    }
    if (safeLinks.length) base.securityLinks = safeLinks;
  }
  const ALLOWED_SITE_PAGES = new Set(['market-volatility', 'stock-selection', 'bond-safety']);
  if (Array.isArray(exercise.siteLinks) && exercise.siteLinks.length) {
    const safeSiteLinks = [];
    for (const item of exercise.siteLinks.slice(0, 4)) {
      if (!item || typeof item !== 'object') continue;
      const page = String(item.page || '').trim();
      if (!ALLOWED_SITE_PAGES.has(page)) continue;
      const label = String(item.label || page).trim().slice(0, 50);
      safeSiteLinks.push({ page, label });
    }
    if (safeSiteLinks.length) base.siteLinks = safeSiteLinks;
  }
  if (Array.isArray(exercise.liveMetrics) && exercise.liveMetrics.length) {
    const safeMetrics = exercise.liveMetrics
      .map((m) => String(m || '').trim())
      .filter((m) => m === 'cn10y_bond_yield');
    if (safeMetrics.length) base.liveMetrics = safeMetrics;
  }
  if (exercise.type === 'checklist') {
    base.options = Array.isArray(exercise.options) ? exercise.options.map((x) => String(x)) : [];
    base.allowOther = Boolean(exercise.allowOther);
    base.otherPlaceholder = String(exercise.otherPlaceholder || '');
    base.hint = String(exercise.hint || '');
  } else if (exercise.type === 'dice_game') {
    const variants = Array.isArray(exercise.variants) ? exercise.variants : [];
    const chosen = variants.find((v) => String(v && v.key) === String(assignedVariantKey)) || variants[0] || null;
    base.choices = Array.isArray(exercise.choices) ? exercise.choices.map((x) => String(x)) : ['玩', '不玩'];
    base.reasonPlaceholder = String(exercise.reasonPlaceholder || '写下你的判断理由…');
    if (chosen) {
      base.assignedVariant = {
        key: String(chosen.key || ''),
        desc: String(chosen.desc || ''),
        expected: submitted ? String(chosen.expected || '') : null,
      };
    }
  } else if (exercise.type === 'return_survey') {
    base.quickRates = Array.isArray(exercise.quickRates) ? exercise.quickRates.map((x) => String(x)) : [];
    base.reasonPlaceholder = String(exercise.reasonPlaceholder || '');
  } else if (exercise.type === 'classify_from_ex1') {
    base.notePlaceholder = String(exercise.notePlaceholder || '');
  } else if (exercise.type === 'single_choice') {
    base.choices = Array.isArray(exercise.choices) ? exercise.choices.map((x) => String(x)) : [];
    base.reasonPlaceholder = String(exercise.reasonPlaceholder || exercise.placeholder || '写下你的判断依据或算账过程…');
  } else {
    base.placeholder = String(exercise.placeholder || exercise.reasonPlaceholder || '写下你的作答内容…');
  }
  return base;
}

function appendRichAnswerBlock(blocks, label, rawText) {
  const txt = String(rawText || '').trim();
  if (!txt) return;
  if (txt.includes('\n') || /^([#>*\-|`]|!\[)/m.test(txt)) {
    blocks.push(`**${label}**：\n\n${txt}`);
  } else {
    blocks.push(`- ${label}：${txt}`);
  }
}

function formatInlineExercisesToHomeworkMarkdown(exercises, draftsByExerciseId) {
  const list = Array.isArray(exercises) ? exercises : [];
  if (!list.length) return '';
  const map = draftsByExerciseId instanceof Map ? draftsByExerciseId : new Map();
  const blocks = ['## 课中作业汇总'];
  for (let i = 0; i < list.length; i++) {
    const ex = list[i];
    if (!ex || !ex.id) continue;
    const draft = map.get(ex.id) || null;
    const ans = (draft && draft.answer_json && typeof draft.answer_json === 'object') ? draft.answer_json : {};
    blocks.push(`\n### ${i + 1}. ${ex.title || ex.id}`);
    if (!draft || !draft.submitted_at) {
      blocks.push('- （尚未作答）');
      continue;
    }
    if (ex.type === 'checklist') {
      const sel = Array.isArray(ans.selected) ? ans.selected.filter(Boolean) : [];
      const other = String(ans.other || '').trim();
      if (other) sel.push(other);
      blocks.push(`- 参与过的项目：${sel.length ? sel.join('、') : '无'}`);
    } else if (ex.type === 'dice_game') {
      const vKey = draft.assigned_variant_key || ans.variantKey || '';
      const vObj = Array.isArray(ex.variants) ? ex.variants.find((v) => String(v.key) === String(vKey)) : null;
      const vLabel = vObj && vObj.label ? vObj.label : (vKey ? `${vKey}卷` : '随机卷');
      blocks.push(`- 分配题目：${vLabel}`);
      blocks.push(`- 选择：${ans.choice || '未选择'}`);
      appendRichAnswerBlock(blocks, '理由', ans.reason);
    } else if (ex.type === 'return_survey') {
      blocks.push(`- 适当年化收益率预期：${ans.rate || '未填写'}`);
      appendRichAnswerBlock(blocks, '理由', ans.reason);
    } else if (ex.type === 'classify_from_ex1') {
      const cls = (ans.classification && typeof ans.classification === 'object') ? ans.classification : {};
      const inv = Object.keys(cls).filter((k) => cls[k] === 'investment');
      const spec = Object.keys(cls).filter((k) => cls[k] === 'speculation');
      blocks.push(`- 归类为「投资」：${inv.length ? inv.join('、') : '无'}`);
      blocks.push(`- 归类为「投机」：${spec.length ? spec.join('、') : '无'}`);
      appendRichAnswerBlock(blocks, '复盘说明', ans.note);
    } else if (ex.type === 'single_choice') {
      blocks.push(`- 选择：${ans.choice || '未选择'}`);
      appendRichAnswerBlock(blocks, '依据与说明', ans.reason);
    } else if (ans.text || ans.reason) {
      appendRichAnswerBlock(blocks, '作答', ans.text || ans.reason);
    }
  }
  return blocks.join('\n').trim();
}

function validateCoursePackManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    throw createRuleError(400, '课程包 manifest.json 格式无效', 'invalid_manifest');
  }
  if (manifest.schemaVersion !== COURSE_PACK_SCHEMA_VERSION) {
    throw createRuleError(400, `不支持的课程包协议版本（需为 ${COURSE_PACK_SCHEMA_VERSION}）`, 'invalid_manifest_version');
  }
  const audio = manifest.audio;
  if (!audio || typeof audio !== 'object' || !Array.isArray(audio.segments) || !audio.segments.length) {
    throw createRuleError(400, '课程包缺少有效的音频分片清单', 'invalid_manifest_audio');
  }
  if (audio.segments.length > 1000) {
    throw createRuleError(400, '单课时音频分片数量超过上限（最多 1000 片）', 'invalid_manifest_audio');
  }
  const slides = manifest.slides;
  if (!Array.isArray(slides) || !slides.length || slides.length > 300) {
    throw createRuleError(400, '课程包必须包含 1 到 300 页 PPT 配置', 'invalid_manifest_slides');
  }
  const durationSec = Number(audio.durationSec || (manifest.lesson && manifest.lesson.durationSec) || 0);
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > 86400) {
    throw createRuleError(400, '课程包音频总时长无效', 'invalid_manifest_duration');
  }
  return {
    durationSec: Math.round(durationSec * 100) / 100,
    segmentCount: audio.segments.length,
    slideCount: slides.length,
  };
}

function validateTimelineUpdate(body, existingManifest, existingExercises) {
  const manifest = Object.assign({}, existingManifest || {});
  const slides = Array.isArray(manifest.slides) ? manifest.slides.map((s) => Object.assign({}, s)) : [];
  if (Array.isArray(body.slides)) {
    const byIdx = new Map(body.slides.map((s) => [Number(s.index), s]));
    for (let i = 0; i < slides.length; i++) {
      const upd = byIdx.get(Number(slides[i].index));
      if (!upd) continue;
      const startSec = Number(upd.startSec);
      if (!Number.isFinite(startSec) || startSec < 0 || startSec > 86400) {
        throw createRuleError(400, `第 ${slides[i].index} 页 PPT 起始秒数无效`, 'invalid_timeline');
      }
      slides[i].startSec = Math.round(startSec * 10) / 10;
      if (upd.title !== undefined) {
        const t = String(upd.title || '').trim().slice(0, 120);
        if (t) slides[i].title = t;
      }
    }
    slides.sort((a, b) => Number(a.index) - Number(b.index));
    const totalDur = Number((manifest.audio && manifest.audio.durationSec) || 0);
    for (let i = 0; i < slides.length; i++) {
      slides[i].endSec = i + 1 < slides.length ? slides[i + 1].startSec : totalDur;
    }
    manifest.slides = slides;
  }

  if (Array.isArray(body.handoutAnchors)) {
    manifest.handoutAnchors = body.handoutAnchors.slice(0, 200).map((a) => {
      const startSec = Number(a && a.startSec);
      if (!Number.isFinite(startSec) || startSec < 0 || startSec > 86400) {
        throw createRuleError(400, '讲义章节锚点秒数无效', 'invalid_timeline');
      }
      return {
        heading: String((a && a.heading) || '').trim().slice(0, 160),
        startSec: Math.round(startSec * 10) / 10,
        slideIndex: Math.max(1, Math.floor(Number((a && a.slideIndex) || 1))),
      };
    }).filter((a) => a.heading);
  }

  let exercises = Array.isArray(existingExercises) ? existingExercises.map((e) => Object.assign({}, e)) : [];
  if (Array.isArray(body.exercises)) {
    const byId = new Map(body.exercises.map((e) => [String(e.id || ''), e]));
    exercises = exercises.map((ex) => {
      const upd = byId.get(String(ex.id || ''));
      if (!upd) return ex;
      const triggerSec = Number(upd.triggerSec);
      if (!Number.isFinite(triggerSec) || triggerSec < 0 || triggerSec > 86400) {
        throw createRuleError(400, `随堂练习 ${ex.id} 触发秒数无效`, 'invalid_timeline');
      }
      const next = Object.assign({}, ex, { triggerSec: Math.round(triggerSec * 10) / 10 });
      if (upd.slideIndex !== undefined) {
        next.slideIndex = Math.max(1, Math.floor(Number(upd.slideIndex) || 1));
      }
      return next;
    });
  }

  return { mediaManifestJson: manifest, inlineExercisesJson: exercises };
}

module.exports = {
  BVID_RE,
  ACCESS_LEVELS,
  ENTITY_STATUSES,
  ASSIGNMENT_MODES,
  SUBMISSION_STATES,
  PEER_SHARE_STATES,
  REVIEW_RESULTS,
  STAFF_ROLES,
  DELIVERY_MODES,
  MEDIA_PACK_KEY_RE,
  COURSE_PACK_SCHEMA_VERSION,
  createRuleError,
  actorSubjectId,
  actorHasPerm,
  isLoggedInActor,
  parseBilibiliVideoInput,
  buildBilibiliEmbedUrl,
  buildBilibiliWatchUrl,
  formatVideoDuration,
  extractBilibiliPagelistDuration,
  hasFormalCourseAccess,
  canManageCourse,
  canGradeCourse,
  canWatchLesson,
  canSubmitLessonHomework,
  canReadOwnHomeworkHistory,
  canReadPeerHomeworks,
  extractCourseAttachmentIds,
  countMarkdownImages,
  buildPlainSummary,
  maskDisplayName,
  sha256Hex,
  isNonEmptyTeacherDraft,
  assignDeterministicVariantKey,
  projectExerciseForStudent,
  formatInlineExercisesToHomeworkMarkdown,
  validateCoursePackManifest,
  validateTimelineUpdate,
};
