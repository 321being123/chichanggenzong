'use strict';

// 股市模拟沙盘同源 SSE 通知中心（2026-11-30 权限二期 §9.3.1）
// 1) 双通道登记：按场次、账号主体（subjectId）、会话与通道（student / teacher）登记连接，各自投影事件。
// 2) 提交边界暂停：角色收回、场次接管、删场、禁用等事务提交边界内暂停受影响推送，提交后立即发 access_revoked 并关闭，回滚则恢复。
// 3) 双身份隔离：教师失权仅关闭 teacher 通道，保留同一账号仍有效的 student 通道。
// 4) 合并低频权威复核：按 (classroomId, subjectId, channel) 去重合并，定期复核会话/状态/权限/场次归属，
//    状态不明（瞬时查库异常）时保持暂停，避免授权失效后的业务事件越过提交边界。

const accessControl = require('./accessControl');
const classroomRepo = require('../repositories/classroomRepository');

const subscribersByClassroom = new Map(); // classroomId(string) -> Set<conn>
const pausedSubjects = new Map();         // subjectId(string) -> refCount
const pausedClassrooms = new Map();       // classroomId(string) -> refCount
const unknownPauseKeys = new Set();       // `${classroomId}:${subjectId}:${channel}`
let nextConnId = 1;

function bumpMap(map, key, delta) {
  const k = String(key || '');
  if (!k) return;
  const next = (map.get(k) || 0) + delta;
  if (next <= 0) map.delete(k);
  else map.set(k, next);
}

function connKey(conn) {
  return `${conn.classroomId}:${conn.subjectId}:${conn.channel}`;
}

function isConnPaused(conn) {
  if (pausedClassrooms.has(String(conn.classroomId))) return true;
  if (conn.subjectId && pausedSubjects.has(String(conn.subjectId))) return true;
  if (unknownPauseKeys.has(connKey(conn))) return true;
  return false;
}

const MAX_CONNS_PER_SUBJECT_CLASSROOM = 3;

function subscribe(classroomId, res, opts = {}) {
  const key = String(classroomId);
  if (!subscribersByClassroom.has(key)) {
    subscribersByClassroom.set(key, new Set());
  }
  const conn = {
    id: nextConnId++,
    classroomId: Number(classroomId),
    res,
    channel: opts.channel === 'teacher' ? 'teacher' : 'student',
    subjectId: String(opts.subjectId || ''),
    username: String(opts.username || ''),
    sessionId: String(opts.sessionId || ''),
    sessionAuthVersion: opts.sessionAuthVersion == null ? null : Number(opts.sessionAuthVersion),
    onRevoke: typeof opts.onRevoke === 'function' ? opts.onRevoke : null,
    closed: false,
  };
  const set = subscribersByClassroom.get(key);
  // 同场次同主体同通道最多保留 3 条活跃 SSE 连接，超出时驱逐最早连接并释放心跳定时器
  const ownerKey = conn.subjectId || conn.username;
  if (ownerKey) {
    const sameOwner = [];
    for (const existing of set) {
      if (existing.closed) continue;
      if (existing.channel !== conn.channel) continue;
      if ((existing.subjectId || existing.username) === ownerKey) sameOwner.push(existing);
    }
    while (sameOwner.length >= MAX_CONNS_PER_SUBJECT_CLASSROOM) {
      const oldest = sameOwner.shift();
      try {
        oldest.res.write(`event: connection_replaced\ndata: ${JSON.stringify({ classroomId: oldest.classroomId, channel: oldest.channel, reason: 'connection_limit' })}\n\n`);
      } catch (_) {}
      try {
        if (typeof oldest.res.end === 'function') oldest.res.end();
      } catch (_) {}
      oldest.closed = true;
      set.delete(oldest);
      if (oldest.onRevoke) {
        try { oldest.onRevoke('connection_limit'); } catch (_) {}
      }
    }
  }
  set.add(conn);
  return () => {
    conn.closed = true;
    const s = subscribersByClassroom.get(key);
    if (s) {
      s.delete(conn);
      if (s.size === 0) subscribersByClassroom.delete(key);
    }
  };
}

function broadcastStateChange(classroomId, payload) {
  const key = String(classroomId);
  const set = subscribersByClassroom.get(key);
  if (!set || set.size === 0) return 0;

  const basePayload = {
    classroomId: Number(classroomId),
    roundNo: Number(payload.roundNo),
    stateVersion: Number(payload.stateVersion),
    status: String(payload.status || ''),
    reason: String(payload.reason || 'state'),
  };
  const teacherFrame = `event: state_change\ndata: ${JSON.stringify(Object.assign({}, basePayload, { channel: 'teacher' }))}\n\n`;
  const studentFrame = `event: state_change\ndata: ${JSON.stringify(Object.assign({}, basePayload, { channel: 'student' }))}\n\n`;

  let sent = 0;
  for (const conn of Array.from(set)) {
    if (conn.closed) { set.delete(conn); continue; }
    if (isConnPaused(conn)) continue;
    // 学员提交进度事件仅需推给教师通道，避免无谓触发学员刷新
    if (basePayload.reason === 'submission' && conn.channel === 'student') continue;
    const frame = conn.channel === 'teacher' ? teacherFrame : studentFrame;
    try {
      conn.res.write(frame);
      sent++;
    } catch (e) {
      conn.closed = true;
      set.delete(conn);
    }
  }
  if (set.size === 0) subscribersByClassroom.delete(key);
  return sent;
}

function pausePush({ subjectIds = [], classroomIds = [] } = {}) {
  for (const s of subjectIds) bumpMap(pausedSubjects, s, 1);
  for (const c of classroomIds) bumpMap(pausedClassrooms, c, 1);
}

function resumePush({ subjectIds = [], classroomIds = [] } = {}) {
  for (const s of subjectIds) bumpMap(pausedSubjects, s, -1);
  for (const c of classroomIds) bumpMap(pausedClassrooms, c, -1);
}

function revokeConnections({ subjectId = null, classroomId = null, channel = 'teacher', reason = 'access_revoked' } = {}) {
  const targetSubject = subjectId != null && subjectId !== '' ? String(subjectId) : null;
  const targetClassroom = classroomId != null && classroomId !== '' ? String(classroomId) : null;
  const targetChannel = channel === 'all' ? 'all' : (channel === 'student' ? 'student' : 'teacher');

  let closedCount = 0;
  const keys = targetClassroom ? [targetClassroom] : Array.from(subscribersByClassroom.keys());
  for (const key of keys) {
    const set = subscribersByClassroom.get(key);
    if (!set) continue;
    for (const conn of Array.from(set)) {
      if (targetChannel !== 'all' && conn.channel !== targetChannel) continue;
      if (targetSubject && conn.subjectId !== targetSubject) continue;
      if (conn.closed) { set.delete(conn); continue; }

      const revokePayload = JSON.stringify({
        classroomId: conn.classroomId,
        channel: conn.channel,
        reason: String(reason || 'access_revoked'),
      });
      try {
        conn.res.write(`event: access_revoked\ndata: ${revokePayload}\n\n`);
      } catch (_) {}
      try {
        if (typeof conn.res.end === 'function') conn.res.end();
      } catch (_) {}
      conn.closed = true;
      set.delete(conn);
      unknownPauseKeys.delete(connKey(conn));
      if (conn.onRevoke) {
        try { conn.onRevoke(reason); } catch (_) {}
      }
      closedCount++;
    }
    if (set.size === 0) subscribersByClassroom.delete(key);
  }
  return closedCount;
}

function closeAllSubscribers(reason = 'server_shutdown') {
  let closedCount = 0;
  for (const [key, set] of Array.from(subscribersByClassroom.entries())) {
    for (const conn of Array.from(set)) {
      if (conn.closed) { set.delete(conn); continue; }
      try {
        conn.res.write(`event: shutdown\ndata: ${JSON.stringify({ classroomId: conn.classroomId, channel: conn.channel, reason: String(reason || 'server_shutdown') })}\n\n`);
      } catch (_) {}
      try {
        if (typeof conn.res.end === 'function') conn.res.end();
      } catch (_) {}
      conn.closed = true;
      set.delete(conn);
      unknownPauseKeys.delete(connKey(conn));
      if (conn.onRevoke) {
        try { conn.onRevoke(reason); } catch (_) {}
      }
      closedCount++;
    }
    subscribersByClassroom.delete(key);
  }
  return closedCount;
}

function activeConnectionCount() {
  let total = 0;
  for (const set of subscribersByClassroom.values()) total += set.size;
  return total;
}

function inspectConnections() {
  const out = [];
  for (const set of subscribersByClassroom.values()) {
    for (const conn of set) {
      out.push({
        id: conn.id,
        classroomId: conn.classroomId,
        channel: conn.channel,
        subjectId: conn.subjectId,
        username: conn.username,
        paused: isConnPaused(conn),
      });
    }
  }
  return out;
}

// 默认权威复核器：按场次与主体去重调用，覆盖会话过期、禁用、角色撤权、场次接管与删场
async function defaultAuthoritativeVerifier(group) {
  const { classroomId, subjectId, channel, sessionAuthVersions } = group;
  if (!subjectId) return { ok: false, reason: 'missing_subject' };
  const user = await classroomRepo.readUserAuthForSseRecheck(subjectId);
  if (!user || user.status !== 'active') return { ok: false, reason: 'user_inactive' };
  if (sessionAuthVersions.length && sessionAuthVersions.every((v) => v !== Number(user.auth_version))) {
    return { ok: false, reason: 'session_expired' };
  }
  const classroom = await classroomRepo.findClassroomById(classroomId);
  if (!classroom) return { ok: false, reason: 'classroom_deleted' };
  if (channel === 'teacher') {
    if (String(classroom.owner_subject_id) !== String(subjectId)) {
      return { ok: false, reason: 'handover' };
    }
    const access = await accessControl.loadSubjectAccess(user.username);
    if ((access.permissions || []).indexOf('classroom.teach') < 0) {
      return { ok: false, reason: 'permission_revoked' };
    }
    return { ok: true };
  }
  const member = await classroomRepo.findMemberBySubject(classroomId, subjectId);
  if (!member) return { ok: false, reason: 'not_member' };
  return { ok: true };
}

// 合并低频权威复核：按 (classroomId, subjectId, channel) 去重，避免逐连接/逐心跳查库
async function runAuthoritativeRecheck(verifier = defaultAuthoritativeVerifier) {
  const groups = new Map();
  for (const set of subscribersByClassroom.values()) {
    for (const conn of set) {
      if (conn.closed) continue;
      const gk = connKey(conn);
      if (!groups.has(gk)) {
        groups.set(gk, {
          key: gk,
          classroomId: conn.classroomId,
          subjectId: conn.subjectId,
          username: conn.username,
          channel: conn.channel,
          sessionAuthVersions: [],
        });
      }
      if (conn.sessionAuthVersion != null) {
        groups.get(gk).sessionAuthVersions.push(conn.sessionAuthVersion);
      }
    }
  }

  let checked = 0;
  let revoked = 0;
  let paused = 0;
  for (const group of groups.values()) {
    checked++;
    try {
      const verdict = await verifier(group);
      if (verdict && verdict.ok) {
        unknownPauseKeys.delete(group.key);
      } else {
        unknownPauseKeys.delete(group.key);
        revoked += revokeConnections({
          classroomId: group.classroomId,
          subjectId: group.subjectId,
          channel: group.channel,
          reason: (verdict && verdict.reason) || 'recheck_failed',
        });
      }
    } catch (_) {
      // 权限状态不明时保持暂停，避免授权失效后的业务事件继续下发
      unknownPauseKeys.add(group.key);
      paused++;
    }
  }
  return { checked, revoked, paused };
}

// 注册到统一授权内核：角色变更/停用/账号禁用提交边界内暂停并即时收口
accessControl.registerRevocationHook({
  pause(subjects) {
    pausePush({ subjectIds: subjects });
  },
  resume(subjects) {
    resumePush({ subjectIds: subjects });
  },
  onRevoked(events) {
    for (const evt of (events || [])) {
      if (!evt || !evt.subjectId) continue;
      if (evt.permission === 'all') {
        revokeConnections({ subjectId: evt.subjectId, channel: 'all', reason: evt.reason || 'account_disabled' });
      } else if (evt.permission === 'classroom.teach') {
        revokeConnections({ subjectId: evt.subjectId, channel: 'teacher', reason: evt.reason || 'permission_revoked' });
      }
    }
  },
});

const RECHECK_INTERVAL_MS = 45000;
if (typeof setInterval === 'function') {
  const recheckTimer = setInterval(() => {
    if (activeConnectionCount() === 0) return;
    runAuthoritativeRecheck().catch(() => {});
  }, RECHECK_INTERVAL_MS);
  if (typeof recheckTimer.unref === 'function') recheckTimer.unref();
}

module.exports = {
  subscribe,
  broadcastStateChange,
  pausePush,
  resumePush,
  revokeConnections,
  closeAllSubscribers,
  runAuthoritativeRecheck,
  activeConnectionCount,
  inspectConnections,
  MAX_CONNS_PER_SUBJECT_CLASSROOM,
};
