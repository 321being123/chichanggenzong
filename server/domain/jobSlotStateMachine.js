'use strict';

// 后台任务槽位显式有限状态机（FSM）转移表（方案 3.4 / FIX-11C）。
// 所有槽位状态迁移必须满足本表定义的合法边；非法跳转直接抛出状态机错误。
const SLOT_STATES = Object.freeze([
  'pending',
  'running',
  'waiting_readiness',
  'waiting_external',
  'succeeded',
  'degraded',
  'skipped',
  'blocked',
  'failed',
]);

const ALLOWED_TRANSITIONS = Object.freeze({
  pending: new Set(['running', 'waiting_readiness', 'waiting_external', 'skipped', 'blocked', 'failed']),
  waiting_readiness: new Set(['pending', 'running', 'blocked', 'skipped', 'failed']),
  waiting_external: new Set(['pending', 'running', 'blocked', 'skipped', 'failed']),
  running: new Set(['pending', 'waiting_readiness', 'waiting_external', 'succeeded', 'degraded', 'skipped', 'blocked', 'failed']),
  degraded: new Set(['pending', 'running', 'succeeded']),
  blocked: new Set(['pending', 'running', 'skipped']),
  failed: new Set(['pending', 'running']),
  skipped: new Set(['pending', 'running']),
  succeeded: new Set(['pending', 'running']), // 仅显式手工强制重试允许重开
});

function isValidSlotState(state) {
  return Boolean(state && Object.prototype.hasOwnProperty.call(ALLOWED_TRANSITIONS, state));
}

function canTransitionSlot(fromState, toState) {
  if (!isValidSlotState(fromState) || !isValidSlotState(toState)) return false;
  if (fromState === toState) return true;
  return ALLOWED_TRANSITIONS[fromState].has(toState);
}

function assertValidSlotTransition(fromState, toState, context = '') {
  if (!canTransitionSlot(fromState, toState)) {
    const err = new Error(`非法槽位状态转移: ${String(fromState)} -> ${String(toState)}${context ? ` (${context})` : ''}`);
    err.code = 'INVALID_SLOT_TRANSITION';
    throw err;
  }
}

module.exports = {
  SLOT_STATES,
  ALLOWED_TRANSITIONS,
  isValidSlotState,
  canTransitionSlot,
  assertValidSlotTransition,
};
