'use strict';

function isTestProcess(env = process.env) {
  return String(env.NODE_ENV || '').toLowerCase() === 'test';
}

function assertIsolatedTestName(name) {
  if (!/^[a-z0-9_]{1,63}$/i.test(name || '') || !/(^|_)(test|migtest)(_|$)/i.test(name)) {
    throw new Error('测试进程拒绝连接非隔离数据库：须显式指定含 test 或 migtest 标识的库名');
  }
  return name;
}

function assertExplicitTestTarget(env, connectionUrl = env.DATABASE_URL) {
  if (env.PGDATABASE) assertIsolatedTestName(env.PGDATABASE);
  if (!connectionUrl) return assertIsolatedTestName(env.PGDATABASE);

  let name;
  try {
    const url = new URL(connectionUrl);
    if (url.protocol === 'postgres:' || url.protocol === 'postgresql:') {
      name = decodeURIComponent(url.pathname.slice(1));
    }
  } catch {
    throw new Error('测试进程拒绝无效的 PostgreSQL 连接地址');
  }
  return assertIsolatedTestName(name);
}

module.exports = { isTestProcess, assertIsolatedTestName, assertExplicitTestTarget };
