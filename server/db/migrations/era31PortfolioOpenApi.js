'use strict';

// ========== 迁移 263：个人开放 API 密钥账户级授权表（2026-12-27） ==========
// 原则：全部建于 public Schema，严禁 CREATE SCHEMA；幂等可重跑；
// 账户级授权仅允许 desensitized（脱敏）或 full（完整读取），无记录即禁止；
// account_id 按 TEXT 存储，兼容既有 64 位十六进制标识与 UUID；
// 外键级联删除：密钥或账户删除时自动清除对应授权，删除后同名重建必须重新授权。

async function migration263ApiTokenAccountGrants(dbPool) {
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS public.user_api_token_accounts (
      token_id UUID NOT NULL REFERENCES public.user_api_tokens(token_id) ON DELETE CASCADE,
      account_id TEXT NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
      access_level VARCHAR(16) NOT NULL CHECK (access_level IN ('desensitized', 'full')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (token_id, account_id)
    );

    CREATE INDEX IF NOT EXISTS idx_user_api_token_accounts_account
      ON public.user_api_token_accounts (account_id);
  `);
}

module.exports = {
  migration263ApiTokenAccountGrants,
};
