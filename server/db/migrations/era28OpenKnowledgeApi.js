// ========== 迁移 256：知识分享开放发文 API 密钥与外部来源幂等映射（2026-12-13） ==========
// 原则：全部建于 public Schema，严禁 CREATE SCHEMA；幂等可重跑；
// 令牌表绑定不可复用 users.subject_id 且仅存 SHA-256 哈希，不存明文；
// 外部来源映射表通过 ON DELETE CASCADE 跟随 articles 删除自动清理。
'use strict';

const { pool: defaultPool } = require('../connection');

async function migration256KnowledgeOpenApi(dbPool = defaultPool) {
  await dbPool.query(`
    -- 1. 个人开放 API 密钥表（最小权限、可随时吊销、绑定不可复用主体 subject_id）
    CREATE TABLE IF NOT EXISTS public.user_api_tokens (
      token_id UUID PRIMARY KEY,
      subject_id UUID NOT NULL,
      username TEXT NOT NULL,
      name VARCHAR(80) NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
      token_prefix VARCHAR(24) NOT NULL CHECK (char_length(btrim(token_prefix)) BETWEEN 6 AND 24),
      token_hash CHAR(64) NOT NULL UNIQUE,
      scopes TEXT[] NOT NULL DEFAULT '{}'::text[],
      expires_at TIMESTAMPTZ NULL,
      revoked_at TIMESTAMPTZ NULL,
      last_used_at TIMESTAMPTZ NULL,
      last_used_ip_hash VARCHAR(64) NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS idx_user_api_tokens_subject_created
      ON public.user_api_tokens (subject_id, created_at DESC);

    -- 2. 文章 ⇄ 外部来源幂等映射表（支持同一篇语雀文稿多次修订原地更新，保留评论与首次通知水位）
    CREATE TABLE IF NOT EXISTS public.article_external_links (
      id BIGSERIAL PRIMARY KEY,
      article_id INTEGER NOT NULL UNIQUE REFERENCES public.articles(id) ON DELETE CASCADE,
      owner_subject_id UUID NOT NULL,
      source_system VARCHAR(32) NOT NULL CHECK (source_system IN ('yuque')),
      external_id VARCHAR(128) NOT NULL CHECK (char_length(btrim(external_id)) BETWEEN 1 AND 128),
      external_url TEXT NULL,
      content_sha256 CHAR(64) NULL,
      last_synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_article_external_links_source_ext UNIQUE (source_system, external_id)
    );

    CREATE INDEX IF NOT EXISTS idx_article_external_links_owner
      ON public.article_external_links (owner_subject_id, source_system);
  `);
}

async function migration257ApiTokenEncryptedCopy(dbPool = defaultPool) {
  await dbPool.query(`
    ALTER TABLE public.user_api_tokens
      ADD COLUMN IF NOT EXISTS token_ciphertext TEXT NULL;
  `);
}

// 迁移 258（线上反馈 #270）：文章分类记录是否已手动调整过排序；
// 未调整过排序的分类按发布/更新时间由近到远排序，已手动调整过的分类保持 sort_order 手动排序。
async function migration258ArticleCategoryManualSort(dbPool = defaultPool) {
  await dbPool.query(`
    ALTER TABLE public.article_categories
      ADD COLUMN IF NOT EXISTS manual_sort_enabled BOOLEAN NOT NULL DEFAULT FALSE;

    UPDATE public.article_categories c
       SET manual_sort_enabled = TRUE
     WHERE COALESCE(c.manual_sort_enabled, FALSE) = FALSE
       AND EXISTS (
         SELECT 1
           FROM public.articles a1
           JOIN public.articles a2
             ON a2.category_id = a1.category_id
            AND a2.id > a1.id
          WHERE a1.category_id = c.id
            AND a1.sort_order > a2.sort_order
       );
  `);
}

module.exports = {
  migration256KnowledgeOpenApi,
  migration257ApiTokenEncryptedCopy,
  migration258ArticleCategoryManualSort,
};
