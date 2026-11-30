'use strict';

async function lockAccountScope(tx, accountIdOrKey) {
  if (!tx || typeof tx.query !== 'function') throw new TypeError('账户锁需要调用方的事务');
  const byId = typeof accountIdOrKey === 'string' && accountIdOrKey.length > 0;
  const key = accountIdOrKey && typeof accountIdOrKey === 'object' ? accountIdOrKey : {};
  if (!byId && (!key.username || !key.accountName)) throw new TypeError('缺少账户身份');

  const account = await (byId
    ? tx.query('SELECT id, username, account_name FROM accounts WHERE id=$1 FOR UPDATE', [accountIdOrKey])
    : tx.query('SELECT id, username, account_name FROM accounts WHERE username=$1 AND account_name=$2 FOR UPDATE',
      [key.username, key.accountName]));
  if (account.rows.length !== 1) return null;
  const row = account.rows[0];
  await tx.query('SELECT 1 FROM account_data WHERE username=$1 AND account_name=$2 FOR UPDATE',
    [row.username, row.account_name]);
  return row;
}

module.exports = { lockAccountScope };
