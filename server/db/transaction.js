// 统一事务封装（批次0，应用分层整改方案 5.1）。
//
// 合同：
// 1) 拥有事务：withTransaction(fn) → checkout → BEGIN → fn(client) → COMMIT。
//    成功提交，异常 ROLLBACK 后抛出「原错误」；回滚自身失败只挂到 error.rollbackError，
//    不覆盖原错误。finally 只释放本次取得的连接，不触碰外部传入的连接。
// 2) 复用外层事务：withTransaction(fn, { tx }) 直接以 tx 调用 fn，
//    不 BEGIN / COMMIT / ROLLBACK / release。这不是隐式嵌套事务，
//    需要局部容错请调用方自行使用 SAVEPOINT。
// 3) 会话级基础设施不适用本封装：externalCallGuard 的 advisory lock 跨网络请求持锁，
//    连接归属和释放者按 governance/architecture-boundaries.json 的 exceptions 登记。
const { pool } = require('./connection');
const ISOLATION_LEVELS = new Set(['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);

/**
 * @template T
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @param {{ tx?: import('pg').PoolClient, isolation?: string, readOnly?: boolean, beforeCommit?: (client: import('pg').PoolClient) => Promise<void> }} [options]
 * @returns {Promise<T>}
 */
async function withTransaction(fn, options = {}) {
  if (typeof fn !== 'function') throw new TypeError('withTransaction 需要事务函数');
  const { tx, isolation, readOnly, beforeCommit } = options || {};
  if (beforeCommit !== undefined && typeof beforeCommit !== 'function') {
    throw new TypeError('withTransaction 的 beforeCommit 必须是函数');
  }
  if (isolation !== undefined && !ISOLATION_LEVELS.has(isolation)) {
    throw new TypeError('withTransaction 不支持该隔离级别');
  }
  if (readOnly !== undefined && typeof readOnly !== 'boolean') {
    throw new TypeError('withTransaction 的 readOnly 必须是布尔值');
  }
  if (tx) {
    if (isolation !== undefined || readOnly !== undefined) {
      throw new TypeError('不能在复用外层事务时改变事务属性');
    }
    const reused = await fn(tx);
    // 复用外层事务时无法控制 COMMIT，但仍在返回前执行提交前复核（回调里抛错由外层事务回滚）。
    if (beforeCommit) await beforeCommit(tx);
    return reused;
  }
  const begin = ['BEGIN', isolation && 'ISOLATION LEVEL ' + isolation,
    readOnly === undefined ? '' : (readOnly ? 'READ ONLY' : 'READ WRITE')].filter(Boolean).join(' ');

  const client = await pool.connect();
  let committed = false;
  try {
    await client.query(begin);
    const value = await fn(client);
    // 提交前钩子：在事务内、COMMIT 前执行（用于输入版本锁定复核等必须持续到提交的保护）。
    if (beforeCommit) await beforeCommit(client);
    await client.query('COMMIT');
    committed = true;
    return value;
  } catch (error) {
    if (!committed) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        // 保留原错误，回滚失败只作为附加证据
        if (error && typeof error === 'object') error.rollbackError = rollbackError;
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

/** 实时只读计算并发：只接受 1～4 的整数，其他值回落到 fallback（默认 4）。 */
function normalizeQueryConcurrency(value, fallback = 4) {
  const number = Number(value);
  if (Number.isInteger(number) && number >= 1 && number <= 4) return number;
  return fallback;
}

/** 局部 work_mem：只接受有界的 1～32MB，返回规范大小写；空/0/超大/非法一律关闭。 */
function normalizeReadOnlyWorkMem(value) {
  if (value === undefined || value === null) return '';
  const match = /^(\d+)MB$/i.exec(String(value).trim());
  if (!match) return '';
  const megabytes = Number(match[1]);
  return megabytes >= 1 && megabytes <= 32 ? `${megabytes}MB` : '';
}

/**
 * 只读超时并行查询执行器：允许只读聚合流程以受控并发并行跑多段 SQL，
 * 同时每条语句独立套用 BEGIN TRANSACTION READ ONLY + SET LOCAL statement_timeout，
 * 避免单连接串行放大墙钟，且不把会话级超时残留到连接池。
 */
function createReadOnlyTimeoutExecutor(timeoutMs, options = {}) {
  const safeTimeout = Math.max(1, Math.floor(Number(timeoutMs) || 15000));
  const workMem = normalizeReadOnlyWorkMem(options.workMem) || null;
  return {
    isParallelReadPool: true,
    async query(sql, params) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN TRANSACTION READ ONLY');
        await client.query(`SET LOCAL statement_timeout = ${safeTimeout}`);
        // 只作用于本只读事务；参数化 set_config(..., true) 不拼接、不残留到连接池。
        if (workMem) await client.query('SELECT set_config($1, $2, true)', ['work_mem', workMem]);
        const result = await client.query(sql, params);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch (_) {}
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

module.exports = {
  withTransaction,
  createReadOnlyTimeoutExecutor,
  normalizeQueryConcurrency,
  normalizeReadOnlyWorkMem,
};
