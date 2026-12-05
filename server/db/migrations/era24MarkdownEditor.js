// ========== 迁移 247：Markdown 编辑器文章版本乐观锁、创建幂等墓碑表与多文共享附件表（2026-12-05） ==========
// 契约：docs/Markdown编辑器整体优化与重构研发方案_20261205.md §4.3、§6.1。
// 兼容性：全部新增列均带默认值或可空，新表独立存在，旧版代码回滚时零破坏。

async function migration247MarkdownEditorAttachmentsAndIdempotency(pool) {
  await pool.query(`
    -- 1. 文章版本乐观锁与不可复用作者主体标识
    ALTER TABLE public.articles
      ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE public.articles
      ADD COLUMN IF NOT EXISTS author_subject_id UUID NULL;

    -- 存量文章按当前 users.username 回填不可复用主体 UUID（幂等）
    UPDATE public.articles a
       SET author_subject_id = u.subject_id
      FROM public.users u
     WHERE a.author_subject_id IS NULL
       AND a.author_username IS NOT NULL
       AND u.username = a.author_username;

    -- 2. 新建文章请求幂等墓碑表（1:1 对齐 article_comment_requests 语义）
    CREATE TABLE IF NOT EXISTS public.article_create_requests (
      id BIGSERIAL PRIMARY KEY,
      subject_id UUID NOT NULL,
      client_request_id TEXT NOT NULL CHECK (char_length(client_request_id) BETWEEN 1 AND 64),
      request_hash CHAR(64) NOT NULL,
      article_id INTEGER NULL REFERENCES public.articles(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT uq_article_create_requests_subject_req UNIQUE (subject_id, client_request_id)
    );

    -- 3. 知识库受控图片附件主表（仅限图片，绑定不可复用主体 UUID）
    CREATE TABLE IF NOT EXISTS public.knowledge_attachments (
      attachment_id UUID PRIMARY KEY,
      uploader_subject_id UUID NOT NULL,
      uploader_username TEXT NOT NULL,
      storage_key TEXT NOT NULL UNIQUE,
      original_name TEXT NOT NULL DEFAULT '',
      mime_type TEXT NOT NULL CHECK (mime_type IN ('image/webp', 'image/gif', 'image/png', 'image/jpeg')),
      byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 5242880),
      width INTEGER NULL CHECK (width IS NULL OR width > 0),
      height INTEGER NULL CHECK (height IS NULL OR height > 0),
      sha256 CHAR(64) NOT NULL,
      source_kind TEXT NOT NULL DEFAULT 'upload' CHECK (source_kind IN ('upload', 'paste_remote', 'import_remote')),
      orphaned_at TIMESTAMPTZ NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_knowledge_attachments_subject_sha
      ON public.knowledge_attachments(uploader_subject_id, sha256);

    CREATE INDEX IF NOT EXISTS idx_knowledge_attachments_orphan_due
      ON public.knowledge_attachments(orphaned_at)
      WHERE orphaned_at IS NOT NULL;

    -- 4. 文章 ⇄ 附件多对多引用关联表（支持同一图片跨多篇文章安全复用）
    CREATE TABLE IF NOT EXISTS public.knowledge_attachment_refs (
      article_id INTEGER NOT NULL REFERENCES public.articles(id) ON DELETE CASCADE,
      attachment_id UUID NOT NULL REFERENCES public.knowledge_attachments(attachment_id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (article_id, attachment_id)
    );

    CREATE INDEX IF NOT EXISTS idx_knowledge_attachment_refs_att
      ON public.knowledge_attachment_refs(attachment_id);
  `);
}

module.exports = {
  migration247MarkdownEditorAttachmentsAndIdempotency,
};
