// 投资笔记（知识分享）数据仓储（批次3，从 routes/knowledge 与 routes/admin 迁入的 SQL）。
// 合同：method(params, tx)；只做文章/分类/评论/权限字段的标准读写。
// 可见性、归属校验与状态机语义留在路由；列表筛选的 where 片段由路由构造后传入，
// 仓储内不拼接外部字符串以外的标识符。
const { pool } = require('../db');

// ---------- 用户与权限 ----------
async function readUserAccess(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    'SELECT role, knowledge_enabled, permissions FROM users WHERE username=$1',
    [params.username],
  );
  return rows[0] || null;
}

async function readUserNickname(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query('SELECT nickname FROM users WHERE username=$1', [params.username]);
  return rows[0] || null;
}

// ---------- 分类 ----------
async function listCategories(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT id, name, parent_id, sort_order,
            COALESCE(manual_sort_enabled, false) AS manual_sort_enabled,
            COALESCE(owner_username = $1, false) AS can_manage
       FROM article_categories
       ORDER BY sort_order, id`,
    [params.username || null],
  );
  return rows;
}

async function insertCategory(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `INSERT INTO article_categories (name, parent_id, sort_order, owner_username)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [params.name, params.parentId, params.sortOrder, params.ownerUsername],
  );
  return rows[0];
}

async function renameCategory(params, tx) {
  const runner = tx || pool;
  await runner.query('UPDATE article_categories SET name=$1 WHERE id=$2', [params.name, params.id]);
}

async function deleteCategory(params, tx) {
  const runner = tx || pool;
  await runner.query('DELETE FROM article_categories WHERE id=$1', [params.id]);
}

async function readCategoryOwner(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query('SELECT owner_username FROM article_categories WHERE id=$1', [params.id]);
  return rows[0] || null;
}

async function findCategoryById(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    'SELECT id, name, parent_id, owner_username, COALESCE(manual_sort_enabled, false) AS manual_sort_enabled FROM article_categories WHERE id=$1',
    [params.id],
  );
  return rows[0] || null;
}

async function markCategoryManualSortEnabled(params, tx) {
  const runner = tx || pool;
  await runner.query(
    'UPDATE article_categories SET manual_sort_enabled = TRUE WHERE id = $1',
    [params.id],
  );
}

async function findCategoriesByName(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT id, name, parent_id, owner_username, sort_order
       FROM article_categories
      WHERE lower(btrim(name)) = lower(btrim($1))
      ORDER BY (parent_id IS NULL) DESC, sort_order ASC, id ASC`,
    [params.name],
  );
  return rows;
}

// ---------- 文章 ⇄ 外部来源幂等映射（迁移 256，2026-12-13） ----------
async function lockExternalArticleLinkKey(params, tx) {
  const runner = tx || pool;
  const key = 'ext-art:' + String(params.sourceSystem || '') + ':' + String(params.externalId || '');
  await runner.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
}

async function findExternalArticleLink(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT l.id, l.article_id, l.owner_subject_id::text AS owner_subject_id,
            l.source_system, l.external_id, l.external_url, l.content_sha256, l.last_synced_at,
            a.status, a.article_kind, a.revision, a.share_token, a.published_at, a.updated_at,
            a.author_username, a.author_subject_id::text AS author_subject_id
       FROM public.article_external_links l
       JOIN public.articles a ON a.id = l.article_id
      WHERE l.source_system = $1 AND l.external_id = $2`,
    [params.sourceSystem, params.externalId],
  );
  return rows[0] || null;
}

async function upsertExternalArticleLink(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `INSERT INTO public.article_external_links
      (article_id, owner_subject_id, source_system, external_id, external_url, content_sha256, last_synced_at)
     VALUES ($1, $2::uuid, $3, $4, $5, $6, now())
     ON CONFLICT (source_system, external_id) DO UPDATE SET
       external_url = COALESCE(EXCLUDED.external_url, public.article_external_links.external_url),
       content_sha256 = EXCLUDED.content_sha256,
       last_synced_at = now()
     RETURNING id, article_id, source_system, external_id, external_url, content_sha256, last_synced_at`,
    [
      params.articleId,
      params.ownerSubjectId,
      params.sourceSystem,
      params.externalId,
      params.externalUrl || null,
      params.contentSha256 || null,
    ],
  );
  return rows[0] || null;
}

// ---------- 文章 ----------
// where 由调用方按可见性规则拼好（只含 $n 占位），仓储不解读权限语义。
async function listArticles(params, tx) {
  const runner = tx || pool;
  const orderSql = params && params.orderBy === 'latest'
    ? 'COALESCE(a.published_at, a.updated_at, a.created_at) DESC, a.id DESC'
    : 'a.sort_order ASC, a.id ASC';
  const { rows } = await runner.query(
    `SELECT a.id, a.title, a.summary, a.category_id, c.name AS category_name,
            a.status, a.article_kind, a.view_count, a.author_username,
            a.created_at, a.updated_at, a.published_at, a.sort_order
       FROM articles a
       LEFT JOIN article_categories c ON c.id = a.category_id
       ${params.where || ''}
       ORDER BY ${orderSql}
       LIMIT 200`,
    params.values || [],
  );
  return rows;
}

// 首页最新文章（简报字段）
async function listLatestArticles(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT a.id, a.title, a.summary, c.name AS category_name, a.view_count, a.published_at
       FROM articles a
       LEFT JOIN article_categories c ON c.id = a.category_id
       WHERE a.status='published'
       ORDER BY a.published_at DESC LIMIT $1`,
    [params.limit],
  );
  return rows;
}

async function readArticleById(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT a.*, c.name AS category_name,
            COALESCE(NULLIF(u.nickname, ''), a.author_username) AS author_nickname
       FROM articles a
       LEFT JOIN article_categories c ON c.id = a.category_id
       LEFT JOIN users u ON u.username = a.author_username
       WHERE a.id=$1`,
    [params.id],
  );
  return rows[0] || null;
}

async function readArticleByShareToken(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT a.*, c.name AS category_name,
            COALESCE(NULLIF(u.nickname, ''), a.author_username) AS author_nickname
       FROM articles a
       LEFT JOIN article_categories c ON c.id = a.category_id
       LEFT JOIN users u ON u.username = a.author_username
       WHERE a.share_token=$1`,
    [params.token],
  );
  return rows[0] || null;
}

async function readArticleAuthor(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query('SELECT author_username FROM articles WHERE id=$1', [params.id]);
  return rows[0] || null;
}

// 写作/发布裁决所需的最小字段：作者、主体标识、状态、版本与栏目类型（2026-11-29 / 2026-12-05）
async function readArticleAccess(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    'SELECT author_username, author_subject_id::text AS author_subject_id, status, article_kind, revision FROM articles WHERE id=$1',
    [params.id],
  );
  return rows[0] || null;
}

async function readArticleStatus(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query('SELECT status FROM articles WHERE id=$1', [params.id]);
  return rows[0] || null;
}

async function readArticleStatusAndPublished(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query('SELECT status, published_at FROM articles WHERE id=$1', [params.id]);
  return rows[0] || null;
}

async function readArticleShareToken(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query('SELECT share_token, published_at FROM articles WHERE id=$1', [params.id]);
  return rows[0] || null;
}

// 我的草稿：只返回本人且当前有写作权限的栏目草稿（2026-11-29）
async function listMyDrafts(params, tx) {
  const runner = tx || pool;
  const kinds = Array.isArray(params.kinds) && params.kinds.length ? params.kinds : ['note'];
  const { rows } = await runner.query(
    `SELECT a.id, a.title, a.status, a.article_kind, a.category_id, a.updated_at, a.created_at,
            c.name AS category_name
       FROM articles a
       LEFT JOIN article_categories c ON c.id = a.category_id
      WHERE a.author_username = $1 AND a.status = 'draft' AND a.article_kind = ANY($2::text[])
      ORDER BY a.updated_at DESC, a.id DESC
      LIMIT $3 OFFSET $4`,
    [params.username, kinds, params.limit, params.offset]);
  const counted = await runner.query(
    `SELECT count(*)::int AS c FROM articles
      WHERE author_username=$1 AND status='draft' AND article_kind = ANY($2::text[])`,
    [params.username, kinds]);
  return { items: rows, total: counted.rows[0].c };
}

// 新建：发布时间由 publishNow 布尔决定（不再拼接 now()/NULL 字面量）；同步写入不可复用主体与初始 revision=1
async function insertArticle(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `INSERT INTO articles
      (title, content, html_content, summary, category_id, status, share_token, author_username, author_subject_id, published_at, sort_order, article_kind, revision)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::uuid,
             CASE WHEN $10 THEN now() ELSE NULL END,
             COALESCE((SELECT MAX(sort_order) + 10 FROM articles), 10),
             $11, 1)
     RETURNING id, share_token, status, revision, updated_at`,
    [params.title, params.content, params.htmlContent, params.summary, params.categoryId,
      params.status, params.shareToken, params.authorUsername, params.authorSubjectId || null,
      params.status === 'published',
      params.articleKind === 'research' ? 'research' : 'note'],
  );
  return rows[0];
}

// 编辑：published_at 仅在“草稿首次发布”时置 now()，其余保持原值；每次更新 revision + 1
async function updateArticle(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `UPDATE articles SET
       title=COALESCE($1, title),
       content=COALESCE($2, content),
       summary=COALESCE($3, summary),
       category_id=CASE WHEN $4::boolean THEN $5 ELSE category_id END,
       status=$6,
       published_at=CASE WHEN $8::boolean THEN now() ELSE published_at END,
       revision=revision + 1,
       updated_at=now()
     WHERE id=$7
     RETURNING revision, updated_at`,
    [params.title, params.content, params.summary, params.hasCategoryId, params.categoryId,
      params.status, params.id, params.setPublishedNow === true],
  );
  return rows[0] || null;
}

async function deleteArticle(params, tx) {
  const runner = tx || pool;
  await runner.query('DELETE FROM articles WHERE id=$1', [params.id]);
}

async function publishArticle(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    "UPDATE articles SET status='published', published_at=COALESCE(published_at, now()), share_token=$1, revision=revision + 1, updated_at=now() WHERE id=$2 RETURNING revision, updated_at",
    [params.token, params.id],
  );
  return rows[0] || null;
}

async function unpublishArticle(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    "UPDATE articles SET status='draft', published_at=NULL, revision=revision + 1, updated_at=now() WHERE id=$1 RETURNING revision, updated_at",
    [params.id],
  );
  return rows[0] || null;
}

async function incrementArticleView(params, tx) {
  const runner = tx || pool;
  await runner.query('UPDATE articles SET view_count = view_count + 1 WHERE id=$1', [params.id]);
}

// ---------- 评论 ----------
async function listComments(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT c.id, c.parent_id, c.root_id,
            COALESCE(NULLIF(BTRIM(u.nickname), ''), c.author_username, c.nickname) AS nickname,
            c.content, c.author_username, c.created_at
       FROM article_comments c
       LEFT JOIN users u ON u.username = c.author_username
       WHERE c.article_id=$1 ORDER BY c.created_at ASC`,
    [params.articleId],
  );
  return rows;
}

async function readCommentParent(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    'SELECT id, root_id FROM article_comments WHERE id=$1 AND article_id=$2',
    [params.id, params.articleId],
  );
  return rows[0] || null;
}

async function insertComment(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `INSERT INTO article_comments (article_id, parent_id, root_id, nickname, content, ip_hash, author_username)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, parent_id, root_id, nickname, content, author_username, created_at`,
    [params.articleId, params.parentId, params.rootId, params.nickname, params.content,
      params.ipHash, params.authorUsername],
  );
  return rows[0];
}

async function readCommentAuthor(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query('SELECT author_username FROM article_comments WHERE id=$1', [params.id]);
  return rows[0] || null;
}

async function deleteComment(params, tx) {
  const runner = tx || pool;
  await runner.query('DELETE FROM article_comments WHERE id=$1', [params.id]);
}

// ---------- 后台列表（admin，带分页与计数） ----------
async function adminListArticles(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT a.id, a.title, a.status, a.article_kind, a.view_count, a.author_username, a.published_at, a.updated_at,
            c.name AS category_name
       FROM articles a
       LEFT JOIN article_categories c ON c.id = a.category_id
       ${params.where || ''}
       ORDER BY COALESCE(a.published_at, a.updated_at) DESC
       LIMIT $${(params.values || []).length + 1} OFFSET $${(params.values || []).length + 2}`,
    [...(params.values || []), params.limit, params.offset],
  );
  return rows;
}

async function countArticles(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    'SELECT COUNT(*)::int AS c FROM articles ' + (params.where || ''),
    params.values || [],
  );
  return rows[0] ? rows[0].c : 0;
}

async function adminListComments(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT c.id, c.article_id,
            COALESCE(NULLIF(BTRIM(u.nickname), ''), c.author_username, c.nickname) AS nickname,
            c.content, c.parent_id, c.root_id, c.created_at,
            a.title AS article_title
       FROM article_comments c
       LEFT JOIN articles a ON a.id = c.article_id
       LEFT JOIN users u ON u.username = c.author_username
       ${params.where || ''}
       ORDER BY c.created_at DESC
       LIMIT $${(params.values || []).length + 1} OFFSET $${(params.values || []).length + 2}`,
    [...(params.values || []), params.limit, params.offset],
  );
  return rows;
}

async function countComments(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    'SELECT COUNT(*)::int AS c FROM article_comments ' + (params.where || ''),
    params.values || [],
  );
  return rows[0] ? rows[0].c : 0;
}

async function adminListUsers(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT username, role, status, knowledge_enabled
       FROM users ${params.where || ''} ORDER BY created_at DESC, username`,
    params.values || [],
  );
  return rows;
}

// 分类归属锁定与树形调整：owner 校验在 WHERE 内，越权不可见
async function lockCategoryForUpdate(params, client = pool) {
  return client.query(
    'SELECT id, parent_id FROM article_categories WHERE id=$1 AND owner_username=$2 FOR UPDATE',
    [params.id, params.owner],
  );
}

async function findCategoryForOwner(params, client = pool) {
  return client.query(
    'SELECT id FROM article_categories WHERE id=$1 AND owner_username=$2',
    [params.id, params.owner],
  );
}

async function listCategoryTree(client = pool) {
  return client.query('SELECT id, parent_id FROM article_categories');
}

async function updateCategoryParent(params, client = pool) {
  return client.query(
    'UPDATE article_categories SET parent_id=$1 WHERE id=$2',
    [params.parentId, params.id],
  );
}

// 分类移动：先锁住本分类行，再取同级分类与批量改排序（顺序值按 10 递增）
async function lockCategoryForOwner({ id, username }, client = pool) {
  return client.query(
    'SELECT id, parent_id FROM article_categories WHERE id=$1 AND owner_username=$2 FOR UPDATE',
    [id, username],
  );
}

async function listSiblingCategoryIds({ parentId, excludeId, username }, client = pool) {
  return client.query(
    `SELECT id FROM article_categories
       WHERE parent_id IS NOT DISTINCT FROM $1 AND id<>$2 AND owner_username=$3
       ORDER BY sort_order, id`,
    [parentId, excludeId, username],
  );
}

async function listChildCategoryIds({ parentId, username }, client = pool) {
  return client.query(
    `SELECT id FROM article_categories
         WHERE parent_id IS NOT DISTINCT FROM $1 AND owner_username=$2
         ORDER BY sort_order, id`,
    [parentId, username],
  );
}

async function updateCategorySortOrder({ sortOrder, id }, client = pool) {
  return client.query('UPDATE article_categories SET sort_order=$1 WHERE id=$2', [sortOrder, id]);
}

// 文章排序：先整表加锁读出当前顺序，再按最终顺序回写
async function lockArticlesForReorder(client = pool) {
  return client.query(
    'SELECT id, category_id, author_username, article_kind, sort_order FROM articles ORDER BY sort_order ASC, id ASC FOR UPDATE',
  );
}

async function updateArticleSortOrder({ sortOrder, id }, client = pool) {
  return client.query('UPDATE articles SET sort_order=$1 WHERE id=$2', [sortOrder, id]);
}

// ---------- 评论（通知事务用到的加锁读取，2026-11-15） ----------
// 发表评论必须在同一事务内复核文章状态与作者：共享锁阻止并发撤回/删除在提交前改状态。
async function lockArticleForComment(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT id, status, author_username, title FROM articles WHERE id=$1 FOR SHARE`,
    [params.id],
  );
  return rows[0] || null;
}

// 顶层文章排它锁：评论创建持共享锁（lockArticleForComment），删除/撤回/改草稿/编辑持排它锁，
// 两者互斥才不会有「先失效、后插入」的竞态，同时为 revision 乐观锁提供一致快照。
async function lockArticleForWrite(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    'SELECT id, status, revision, author_subject_id::text AS author_subject_id, watcher_notified_at, updated_at FROM articles WHERE id=$1 FOR UPDATE',
    [params.id],
  );
  return rows[0] || null;
}

// ---------- 文章创建请求幂等墓碑表（2026-12-05，对齐 article_comment_requests） ----------
async function lockArticleCreateRequestKey(params, tx) {
  const runner = tx || pool;
  const key = String(params.subjectId || '') + ':' + String(params.clientRequestId || '');
  await runner.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
}

async function findArticleCreateRequest(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT id, subject_id::text AS subject_id, client_request_id, request_hash, article_id, created_at
       FROM public.article_create_requests
      WHERE subject_id = $1::uuid AND client_request_id = $2`,
    [params.subjectId, params.clientRequestId],
  );
  return rows[0] || null;
}

async function insertArticleCreateRequest(params, tx) {
  const runner = tx || pool;
  await runner.query(
    `INSERT INTO public.article_create_requests (subject_id, client_request_id, request_hash, article_id)
     VALUES ($1::uuid, $2, $3, $4)
     ON CONFLICT (subject_id, client_request_id) DO NOTHING`,
    [params.subjectId, params.clientRequestId, params.requestHash, params.articleId],
  );
}

async function readArticleCreateReplay(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    'SELECT id, share_token, status, revision, updated_at FROM public.articles WHERE id = $1',
    [params.id],
  );
  return rows[0] || null;
}

// 显式父评论：不存在、跨文章都按失败处理，不再悄悄降为一级评论
async function lockCommentParentFull(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT id, article_id, root_id, author_username
       FROM article_comments WHERE id=$1 FOR SHARE`,
    [params.id],
  );
  return rows[0] || null;
}

async function readCommentBrief(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT id, article_id, parent_id, root_id, nickname, content, author_username, created_at
       FROM article_comments WHERE id=$1`,
    [params.id],
  );
  return rows[0] || null;
}

// 删除会级联子评论：先收集整棵子树，用于同事务失效对应通知
async function listCommentSubtreeIds(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `WITH RECURSIVE sub AS (
       SELECT id FROM article_comments WHERE id=$1
       UNION ALL
       SELECT c.id FROM article_comments c JOIN sub ON c.parent_id = sub.id
     )
     SELECT id FROM sub`,
    [params.id],
  );
  return rows.map(function (r) { return r.id; });
}

async function listArticleCommentIds(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    'SELECT id FROM article_comments WHERE article_id=$1', [params.articleId]
  );
  return rows.map(function (r) { return r.id; });
}

// ---------- 文章 ⇄ 证券 / 套利案件关联（迁移 213，2026-11-26） ----------
// 公司归属：股票按 core.company_instruments；可转债自身无归属时经 convertible_bond_profiles.stock_instrument_id 回到正股公司。
const INSTRUMENT_COMPANY_SQL = `COALESCE(
    (SELECT ci.company_id FROM core.company_instruments ci
      WHERE ci.instrument_id = i.instrument_id ORDER BY ci.valid_from DESC NULLS LAST LIMIT 1),
    (SELECT ci2.company_id FROM fundamental.convertible_bond_profiles cbp
       JOIN core.company_instruments ci2 ON ci2.instrument_id = cbp.stock_instrument_id
      WHERE cbp.instrument_id = i.instrument_id ORDER BY ci2.valid_from DESC NULLS LAST LIMIT 1))`;

// 校验并解析待绑定目标：只接受主档中的股票/可转债与已审核套利案件；不存在的一律不返回（由服务层判 400）
async function resolveEntityLinkTargets(params, tx) {
  const runner = tx || pool;
  const codes = (params.instrumentCodes || []).map(function (c) { return String(c || '').trim().toUpperCase(); }).filter(Boolean);
  const caseIds = (params.arbitrageCaseIds || []).map(Number).filter(function (n) { return Number.isSafeInteger(n) && n > 0; });
  const instruments = codes.length ? (await runner.query(
    `SELECT i.instrument_id::text AS instrument_id, i.canonical_code, i.name, i.asset_class,
            ${INSTRUMENT_COMPANY_SQL}::text AS company_id
       FROM core.instruments i
      WHERE upper(i.canonical_code) = ANY($1::text[])
        AND i.asset_class IN ('stock','convertible_bond')`,
    [codes],
  )).rows : [];
  const cases = caseIds.length ? (await runner.query(
    `SELECT c.case_id::text AS case_id, c.target_instrument_id::text AS instrument_id,
            (SELECT ${INSTRUMENT_COMPANY_SQL} FROM core.instruments i WHERE i.instrument_id = c.target_instrument_id)::text AS company_id
       FROM event.arbitrage_cases c
      WHERE c.case_id = ANY($1::bigint[]) AND c.review_status = 'approved'`,
    [caseIds],
  )).rows : [];
  return { instruments, cases };
}

// 整体替换某篇文章的关联（调用方在文章写入同一事务内调用）
async function replaceArticleEntityLinks(params, tx) {
  const runner = tx || pool;
  await runner.query('DELETE FROM public.article_entity_links WHERE article_id=$1', [params.articleId]);
  const links = params.links || [];
  for (let i = 0; i < links.length; i++) {
    const l = links[i];
    await runner.query(
      `INSERT INTO public.article_entity_links (article_id, entity_type, instrument_id, company_id, arbitrage_case_id)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [params.articleId, l.entityType, l.instrumentId || null, l.companyId || null, l.arbitrageCaseId || null],
    );
  }
}

// 列表/详情展示用关联：证券显示代码与名称；套利显示案件类型与目标证券。
// 套利胶囊必须复核案件当前仍满足公开可见口径（已审核、解析有效、未终结）；下架/未过审一律不返回。
async function listEntityLinksForArticles(params, tx) {
  const runner = tx || pool;
  const ids = (params.articleIds || []).map(Number).filter(Number.isInteger);
  if (!ids.length) return [];
  const { rows } = await runner.query(
    `SELECT l.article_id, l.entity_type, l.company_id::text AS company_id,
            l.arbitrage_case_id::text AS case_id,
            i.canonical_code AS code, regexp_replace(COALESCE(i.name,''),'<[^>]+>','','g') AS name, i.asset_class,
            c.strategy_type
       FROM public.article_entity_links l
       LEFT JOIN core.instruments i ON i.instrument_id = l.instrument_id
       LEFT JOIN event.arbitrage_cases c ON c.case_id = l.arbitrage_case_id
      WHERE l.article_id = ANY($1::int[])
        AND (
          l.entity_type = 'instrument'
          OR (l.entity_type = 'arbitrage_case'
              AND c.review_status = 'approved'
              AND (c.parser_version IS NULL OR c.parse_status = 'validated')
              AND c.event_status NOT IN ('completed','terminated','expired'))
        )
      ORDER BY l.article_id, l.id`,
    [ids],
  );
  return rows;
}

// 通知范围：关联证券本身 + 同公司全部股票/可转债 + 关联套利的目标与合并方（参考）证券
// 同时返回 instrument_id 与标准代码：收件人匹配优先用 instrument_id，代码仅作精确兜底，避免裸码跨市场串标。
async function listNotifyTargetsForArticle(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `WITH l AS (SELECT * FROM public.article_entity_links WHERE article_id = $1),
     ids AS (
       SELECT instrument_id FROM l WHERE instrument_id IS NOT NULL
       UNION SELECT c.target_instrument_id FROM l JOIN event.arbitrage_cases c ON c.case_id = l.arbitrage_case_id
       UNION SELECT c.reference_instrument_id FROM l JOIN event.arbitrage_cases c ON c.case_id = l.arbitrage_case_id
       UNION SELECT ci.instrument_id FROM l JOIN core.company_instruments ci ON ci.company_id = l.company_id
       UNION SELECT cbp.instrument_id FROM l
               JOIN core.company_instruments ci ON ci.company_id = l.company_id
               JOIN fundamental.convertible_bond_profiles cbp ON cbp.stock_instrument_id = ci.instrument_id
     )
     SELECT DISTINCT i.instrument_id::text AS instrument_id, upper(i.canonical_code) AS code
       FROM ids JOIN core.instruments i ON i.instrument_id = ids.instrument_id
      WHERE i.asset_class IN ('stock','convertible_bond')
      ORDER BY code`,
    [params.articleId],
  );
  return rows;
}

// 首次发布通知水位：只在 watcher_notified_at 仍为空时写入，返回是否由本次调用占用（true=首次）。
async function markArticleWatcherNotified(params, tx) {
  const runner = tx || pool;
  const { rowCount } = await runner.query(
    'UPDATE articles SET watcher_notified_at = now() WHERE id = $1 AND watcher_notified_at IS NULL',
    [params.articleId],
  );
  return rowCount > 0;
}

// 证券分析/套利详情的关联文章：只取已发布；relation 标注命中来源（本券 / 同公司 / 关联套利）
async function listPublishedArticlesForEntities(params, tx) {
  const runner = tx || pool;
  const instrumentIds = (params.instrumentIds || []).map(String).filter(Boolean);
  const companyIds = (params.companyIds || []).map(String).filter(Boolean);
  const caseIds = (params.arbitrageCaseIds || []).map(String).filter(Boolean);
  if (!instrumentIds.length && !companyIds.length && !caseIds.length) return [];
  const { rows } = await runner.query(
    `SELECT a.id, a.title, a.summary, a.published_at, a.view_count, a.author_username,
            COALESCE(NULLIF(u.nickname, ''), a.author_username) AS author_nickname,
            (SELECT count(*)::int FROM article_comments ac WHERE ac.article_id = a.id) AS comment_count,
            bool_or(l.instrument_id::text = ANY($1::text[])) AS hit_instrument,
            bool_or(l.company_id::text = ANY($2::text[])) AS hit_company,
            bool_or(l.arbitrage_case_id::text = ANY($3::text[])) AS hit_case,
            count(*) OVER() AS total_count
       FROM public.article_entity_links l
       JOIN articles a ON a.id = l.article_id AND a.status = 'published'
       LEFT JOIN users u ON u.username = a.author_username
      WHERE l.instrument_id::text = ANY($1::text[])
         OR l.company_id::text = ANY($2::text[])
         OR l.arbitrage_case_id::text = ANY($3::text[])
      GROUP BY a.id, u.nickname
      ORDER BY a.published_at DESC NULLS LAST, a.id DESC
      LIMIT $4 OFFSET $5`,
    [instrumentIds, companyIds, caseIds, Math.min(Number(params.limit) || 30, 100), Math.max(Number(params.offset) || 0, 0)],
  );
  return rows;
}

// 投资笔记列表按标的筛选：返回命中文章编号集合（证券含同公司，套利按案件）
async function listArticleIdsByEntity(params, tx) {
  const runner = tx || pool;
  const { rows } = await runner.query(
    `SELECT DISTINCT l.article_id
       FROM public.article_entity_links l
      WHERE ($1::text IS NOT NULL AND (
               l.instrument_id IN (SELECT instrument_id FROM core.instruments WHERE upper(canonical_code) = upper($1))
               OR l.company_id IN (SELECT ${INSTRUMENT_COMPANY_SQL} FROM core.instruments i WHERE upper(i.canonical_code) = upper($1))))
         OR ($2::bigint IS NOT NULL AND l.arbitrage_case_id = $2::bigint)`,
    [params.instrumentCode || null, params.caseId || null],
  );
  return rows.map(function (r) { return r.article_id; });
}

// 编辑器关联选择器：股票（A/H）、可转债、已审核套利案件
async function searchLinkableEntities(params, tx) {
  const runner = tx || pool;
  const like = '%' + params.q + '%';
  const limit = Math.min(Number(params.limit) || 12, 30);
  const { rows } = await runner.query(
    `(SELECT 'instrument'::text AS entity_type, i.canonical_code AS code,
             regexp_replace(COALESCE(i.name,''),'<[^>]+>','','g') AS name, i.asset_class,
             NULL::text AS case_id, NULL::text AS strategy_type
        FROM core.instruments i
       WHERE i.asset_class IN ('stock','convertible_bond')
         AND (i.canonical_code ILIKE $1 OR i.name ILIKE $1)
         AND (i.delist_date IS NULL OR i.delist_date > CURRENT_DATE - INTERVAL '365 days')
       ORDER BY CASE WHEN i.canonical_code ILIKE $2 THEN 0 ELSE 1 END, i.asset_class DESC, i.canonical_code
       LIMIT $3)
     UNION ALL
     (SELECT 'arbitrage_case'::text, i.canonical_code, regexp_replace(COALESCE(i.name,''),'<[^>]+>','','g'),
             i.asset_class, c.case_id::text, c.strategy_type
        FROM event.arbitrage_cases c
        JOIN core.instruments i ON i.instrument_id = c.target_instrument_id
       WHERE c.review_status = 'approved'
         AND (i.canonical_code ILIKE $1 OR i.name ILIKE $1)
       ORDER BY c.announced_at DESC NULLS LAST
       LIMIT 6)`,
    [like, params.q + '%', limit],
  );
  return rows;
}

module.exports = {
  resolveEntityLinkTargets,
  replaceArticleEntityLinks,
  listEntityLinksForArticles,
  listNotifyTargetsForArticle,
  markArticleWatcherNotified,
  listPublishedArticlesForEntities,
  listArticleIdsByEntity,
  searchLinkableEntities,
  lockArticleForComment,
  lockArticleForWrite,
  lockArticleCreateRequestKey,
  findArticleCreateRequest,
  insertArticleCreateRequest,
  readArticleCreateReplay,
  lockCommentParentFull,
  readCommentBrief,
  listCommentSubtreeIds,
  listArticleCommentIds,
  lockCategoryForUpdate,
  findCategoryForOwner,
  updateCategoryParent,
  lockCategoryForOwner,
  listSiblingCategoryIds,
  listChildCategoryIds,
  updateCategorySortOrder,
  lockArticlesForReorder,
  updateArticleSortOrder,
  adminListArticles,
  adminListComments,
  adminListUsers,
  countArticles,
  countComments,
  deleteArticle,
  deleteCategory,
  deleteComment,
  incrementArticleView,
  insertArticle,
  insertCategory,
  insertComment,
  listArticles,
  listCategories,
  listCategoryTree,
  listComments,
  listLatestArticles,
  publishArticle,
  readArticleAuthor,
  readArticleAccess,
  listMyDrafts,
  readArticleById,
  readArticleByShareToken,
  readArticleShareToken,
  readArticleStatus,
  readArticleStatusAndPublished,
  readCategoryOwner,
  findCategoryById,
  markCategoryManualSortEnabled,
  findCategoriesByName,
  lockExternalArticleLinkKey,
  findExternalArticleLink,
  upsertExternalArticleLink,
  readCommentAuthor,
  readCommentParent,
  readUserAccess,
  readUserNickname,
  renameCategory,
  unpublishArticle,
  updateArticle,
};
