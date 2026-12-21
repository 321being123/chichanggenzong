// 数据库连接与基础依赖（原 server/db.js 头部，物理拆分）
const { isTestProcess, assertExplicitTestTarget } = require('./testDatabaseTarget');

if (isTestProcess()) {
  assertExplicitTestTarget(process.env);
} else {
  require('dotenv').config();
  if (isTestProcess()) throw new Error('测试模式必须在进程启动时显式指定，不能从 .env 加载');
}
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');
const { DEFAULT_FEE_SETTINGS } = require('../../public/shared/core-fees');

// N0-A.4：直接 `node server/test/*.test.js` 会绕过统一入口（没有隔离测试库、没有本机资源互斥），
// 在没有 NODE_ENV=test 时甚至可能连到业务库。测试文件的唯一受控入口是
// `npm.cmd run test:all` 或 `npm.cmd run test:file -- <文件>`。
if (/[\\/]server[\\/]test[\\/].*\.test\.js$/i.test(process.argv[1] || '') && !process.env.TEST_RUN_ID) {
  // 直接 node 跑测试文件必须硬失败：部分用例会把连接错误兜成 [SKIP] 并退出 0，
  // 只抛异常会被吞成「跳过成功」，等于变相绕过隔离。
  console.error('测试文件必须经受控入口运行：npm.cmd run test:file -- <测试文件>（或 npm.cmd run test:all）。\n' +
    '直接 node 运行会绕过隔离测试库与本机资源互斥，本次不执行任何用例。');
  process.exit(2);
}

// DATA_DIR 指向项目根目录下的 data/（本文件位于 server/db，故需上溯两级）
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// PostgreSQL TLS：PGSSL='true' 启用加密连接；若同时提供 PGSSL_CA（CA 证书路径），
// 则校验服务端证书（rejectUnauthorized=true），防止中间人；否则仅加密不校验（兼容自签名/内网）。
// 全部由环境变量控制，零新增依赖。
let ssl = false;
if (process.env.PGSSL === 'true') {
  ssl = process.env.PGSSL_CA
    ? { rejectUnauthorized: true, ca: fs.readFileSync(process.env.PGSSL_CA) }
    : { rejectUnauthorized: false };
}

const migrationRole = String(process.env.MIGRATION_ROLE || '').trim();
if (migrationRole && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(migrationRole)) {
  throw new Error('MIGRATION_ROLE 格式非法');
}
const roleOptions = migrationRole ? { options: `-c role=${migrationRole}` } : {};
// 测试进程开启 allowExitOnIdle：查询全部结束后空闲连接自动 unref，消除 15+ 测试文件末尾空等默认 10s idleTimeoutMillis
const testPoolOptions = isTestProcess()
  ? {
      allowExitOnIdle: true,
      idleTimeoutMillis: Number(process.env.PGTEST_IDLE_TIMEOUT_MS || 1000),
    }
  : {};
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl,
      ...testPoolOptions,
      ...roleOptions,
    })
  : new Pool({
      host: process.env.PGHOST || 'localhost',
      port: parseInt(process.env.PGPORT || '5432', 10),
      user: process.env.PGUSER || 'postgres',
      password: process.env.PGPASSWORD || '',
      database: process.env.PGDATABASE || 'portfolio',
      max: 10,
      ssl,
      ...testPoolOptions,
      ...roleOptions,
    });

// 空闲连接被服务端单方面断开（PG 重启、网络抖动、管理员 pg_terminate_backend、临时测试库被删）时，
// pg 的 Pool 会向进程抛 'error' 事件；没有监听器时 Node 会把它当未捕获异常、直接退出整个进程。
// 这在生产上是"数据库抖一下就整个服务挂掉"，在测试里表现为"用例全过但进程崩了、退出码 1"。
// 这里只记录并继续运行：坏连接由池自动丢弃，下一次 acquire 会重建。
// 注意必须判 `typeof pool.on === 'function'`：部分测试用替身替换 pg 的 Pool，
// 替身没有事件接口，无条件调用会让模块加载直接崩掉。
if (pool && typeof pool.on === 'function') {
  pool.on('error', (error) => {
    console.error('[db] 连接池空闲连接异常（已忽略，下次取连接自动重连）：' + String((error && error.message) || error).slice(0, 300));
  });
}

// 请求内分段计时（12.2）：包装连接池查询与取连接，仅当存在请求上下文时累计「db（含连接池等待）」与「dbWait」；
// 无请求上下文、回调式调用或计时异常时走原实现，不改变任何查询、事务或错误语义。
const requestTiming = require('../services/requestTiming');
const originalPoolQuery = pool.query.bind(pool);
pool.query = function timedPoolQuery(...args) {
  const started = requestTiming.current() ? requestTiming.nowMs() : null;
  const result = originalPoolQuery(...args);
  if (started === null || !result || typeof result.then !== 'function') return result;
  return result.then(
    (value) => { requestTiming.addSince('db', started); return value; },
    (error) => { requestTiming.addSince('db', started); throw error; }
  );
};
function instrumentTimedClient(client) {
  if (!client || client.__requestTimingWrapped || typeof client.query !== 'function') return client;
  const originalClientQuery = client.query.bind(client);
  client.query = function timedClientQuery(...args) {
    const started = requestTiming.current() ? requestTiming.nowMs() : null;
    const result = originalClientQuery(...args);
    if (started === null || !result || typeof result.then !== 'function') return result;
    return result.then(
      (value) => { requestTiming.addSince('db', started); return value; },
      (error) => { requestTiming.addSince('db', started); throw error; }
    );
  };
  try { client.__requestTimingWrapped = true; } catch (_) {}
  return client;
}
// 池替身未必提供 connect（既有 FakePool 只给 query）：仅对真实具备该方法的池安装包装。
// 同时覆盖回调式 connect（pool.query 内部走此路径）与 Promise 式 connect，确保连接池等待计入 dbWait。
if (pool && typeof pool.connect === 'function') {
  const originalPoolConnect = pool.connect.bind(pool);
  pool.connect = function timedPoolConnect(...args) {
    const context = requestTiming.current();
    if (context === null) return originalPoolConnect(...args);
    const callback = typeof args[0] === 'function' ? args[0] : null;
    const started = requestTiming.nowMs();
    if (callback) {
      return originalPoolConnect(function (error, client, done) {
        requestTiming.addTo(context, 'dbWait', requestTiming.nowMs() - started);
        if (client) instrumentTimedClient(client);
        return callback(error, client, done);
      });
    }
    return originalPoolConnect(...args).then((client) => {
      requestTiming.addTo(context, 'dbWait', requestTiming.nowMs() - started);
      return instrumentTimedClient(client);
    });
  };
}

module.exports = { pool, crypto, fs, path, DATA_DIR, DEFAULT_FEE_SETTINGS };
