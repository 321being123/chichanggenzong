'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { assertIsolatedTestName, assertExplicitTestTarget, isTestProcess } = require('../db/testDatabaseTarget');
const { AppError, ValidationError, ConflictError, NotFoundError, ForbiddenError } = require('../errors/AppError');
const { AdapterError, ABORT_CODES, TushareRequestError, isAdapterAbort } = require('../dataAccess/AdapterError');
const { applyContextPassthrough } = require('../domain/jobContextPassthrough');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

console.log('=== 序 1 底座与 FIX-24 测试库防误写硬锁 ===');

test('FIX-24: 非 test/migtest 库名直接拒绝', () => {
  assert.throws(() => assertIsolatedTestName('portfolio'), /拒绝连接非隔离数据库/);
  assert.throws(() => assertIsolatedTestName(''), /拒绝连接非隔离数据库/);
  assert.throws(() => assertExplicitTestTarget({ PGDATABASE: 'portfolio' }), /拒绝连接非隔离数据库/);
  assert.throws(() => assertExplicitTestTarget({ DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/portfolio' }), /拒绝连接非隔离数据库/);
  assert.equal(assertIsolatedTestName('portfolio_test'), 'portfolio_test');
  assert.equal(assertExplicitTestTarget({ PGDATABASE: 'portfolio_test_arch20261130' }), 'portfolio_test_arch20261130');
});

test('FIX-24: NODE_ENV=test PGDATABASE=portfolio 加载 connection.js 进程非零退出且不读 .env', () => {
  const rootDir = path.join(__dirname, '..', '..');
  const res = spawnSync(process.execPath, ['-e', "require('./server/db/connection')"], {
    cwd: rootDir,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      NODE_ENV: 'test',
      PGDATABASE: 'portfolio',
    },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.notEqual(res.status, 0, '预期非零退出');
  assert.match(res.stderr || '', /拒绝连接非隔离数据库/);
});

test('AppError 子类状态码与错误码正确', () => {
  assert.equal(new ValidationError('bad').status, 400);
  assert.equal(new ForbiddenError('no').status, 403);
  assert.equal(new NotFoundError('missing').status, 404);
  assert.equal(new ConflictError('dup').status, 409);
  assert.ok(new ValidationError('bad') instanceof AppError);
});

test('AdapterError 与 ABORT_CODES 覆盖全部关键中止码', () => {
  for (const code of ['CANCELLED', 'DEADLINE_EXCEEDED', 'JOB_BUDGET_EXCEEDED', 'POLICY_NOT_CONFIGURED', 'DATASET_LOCKED', 'RATE_LIMIT', 'QUOTA_EXHAUSTED', 'CIRCUIT_OPEN', 'INVALID_CREDENTIAL', 'PERMISSION_DENIED']) {
    assert.ok(ABORT_CODES.has(code), `缺少 ${code}`);
    assert.equal(isAdapterAbort(new AdapterError('x', code)), true);
  }
  assert.equal(isAdapterAbort(new TushareRequestError('QUOTA_EXHAUSTED', 'quota')), true);
  assert.equal(isAdapterAbort(new Error('normal')), false);
});

test('jobContextPassthrough 覆盖 FIX-07 ~ FIX-10 透传与非法值丢弃', () => {
  const r1 = applyContextPassthrough({ mode: 'stock_analysis', targetDate: '2026-11-29' }, {
    job_code: 'company_financial_incremental_sync',
    request_payload: { targetDate: '2026-11-20' },
  });
  assert.equal(r1.context.targetDate, '2026-11-20');
  assert.equal(r1.dropped.length, 0);

  const r2 = applyContextPassthrough({ mode: 'selection_backtest' }, {
    job_code: 'stock_analysis_refresh',
    request_payload: { startDate: '2020-01-01', endDate: '2025-12-31', currency: 'HKD' },
  });
  assert.equal(r2.context.startDate, '2020-01-01');
  assert.equal(r2.context.endDate, '2025-12-31');
  assert.equal(r2.context.currency, 'HKD');

  const r3 = applyContextPassthrough({ mode: 'core' }, {
    job_code: 'convertible_bond_announcement_history_sync',
    request_payload: { bondCodes: ['113050'], limit: 5, fromDate: 'bad-date' },
  });
  assert.deepEqual(r3.context.bondCodes, ['113050']);
  assert.equal(r3.context.limit, 5);
  assert.equal(r3.context.fromDate, undefined);
  assert.equal(r3.dropped[0].field, 'fromDate');
});

test('isTestProcess 识别 NODE_ENV=test', () => {
  assert.equal(isTestProcess({ NODE_ENV: 'test' }), true);
  assert.equal(isTestProcess({ NODE_ENV: 'production' }), false);
});

console.log(`序 1 底座与 FIX-24 测试完成：${passed} 项通过`);
