// 217：证券分析全景联动 —— 文章关联证券/套利、关注标的新文章通知、套利红点个人开关（2026-11-26）
// 契约见 docs/技术架构.md 9.10 与 docs/意见反馈与版本发布闭环研发方案_20261023.md 第 14.13 节扩展。
// 编号说明：主线 0.9.5.21 已占用 213–216，本迁移顺延为 217（保留主线原迁移不动）。
// 纯结构增量：不回写任何存量事实；全部 DDL 幂等可重跑，不执行 CREATE SCHEMA（生产迁移账号无库级 CREATE 权限）。
// 回滚兼容：新增列均有默认值，扩展后的 CHECK 约束仍是原取值的超集，旧代码写 feedback/system/comment 与旧 4 项偏好不受影响。
const { pool } = require('../connection');

async function migration217SecurityHubArticlesPreferences() {
  await pool.query(`
    -- 通知类型新增 article（关注标的有新分析文章），目标类型新增 article（定位到文章本身）
    -- 保持向后超集：避免 217 幂等重跑时回退后续迁移（246/248/251）扩展的合法取值
    ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
    ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check
      CHECK (type IN ('feedback','system','comment','article','security_event'));

    ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_target_kind_check;
    ALTER TABLE public.notifications ADD CONSTRAINT notifications_target_kind_check
      CHECK (target_kind IN (
        'none','feedback','notification','article_comment','article',
        'holdings_review_report','holdings_review_workbench',
        'course_homework_review','course_homework_workbench',
        'security'
      ));

    -- 文章撤回/删除时按文章定位失效
    CREATE INDEX IF NOT EXISTS idx_notifications_article_target
      ON public.notifications(target_id)
      WHERE target_kind = 'article';

    -- 个人提醒设置：两项新开关，默认开启；删号随外键清理，同名重注册恢复默认
    ALTER TABLE public.notification_preferences
      ADD COLUMN IF NOT EXISTS watched_security_article BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE public.notification_preferences
      ADD COLUMN IF NOT EXISTS arbitrage_unread_badge BOOLEAN NOT NULL DEFAULT TRUE;

    -- 文章级「首次发布通知」水位：仅首次发布投递一次；撤回后再发布不补发（含撤回期间新增关注者）
    ALTER TABLE public.articles
      ADD COLUMN IF NOT EXISTS watcher_notified_at TIMESTAMPTZ;

    -- 文章 ⇄ 证券 / 套利案件关联：一篇文章多处聚合，评论树唯一（仍在 article_comments）
    CREATE TABLE IF NOT EXISTS public.article_entity_links (
      id BIGSERIAL PRIMARY KEY,
      article_id INTEGER NOT NULL REFERENCES public.articles(id) ON DELETE CASCADE,
      entity_type TEXT NOT NULL,
      instrument_id BIGINT REFERENCES core.instruments(instrument_id) ON DELETE CASCADE,
      company_id BIGINT REFERENCES core.companies(company_id) ON DELETE SET NULL,
      arbitrage_case_id BIGINT REFERENCES event.arbitrage_cases(case_id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE public.article_entity_links DROP CONSTRAINT IF EXISTS ck_article_entity_links_type;
    ALTER TABLE public.article_entity_links ADD CONSTRAINT ck_article_entity_links_type
      CHECK (entity_type IN ('instrument','arbitrage_case'));
    ALTER TABLE public.article_entity_links DROP CONSTRAINT IF EXISTS ck_article_entity_links_target;
    ALTER TABLE public.article_entity_links ADD CONSTRAINT ck_article_entity_links_target
      CHECK (
        (entity_type = 'instrument' AND instrument_id IS NOT NULL AND arbitrage_case_id IS NULL)
        OR (entity_type = 'arbitrage_case' AND arbitrage_case_id IS NOT NULL)
      );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_article_entity_instrument
      ON public.article_entity_links(article_id, instrument_id) WHERE entity_type = 'instrument';
    CREATE UNIQUE INDEX IF NOT EXISTS uq_article_entity_arbitrage
      ON public.article_entity_links(article_id, arbitrage_case_id) WHERE entity_type = 'arbitrage_case';
    CREATE INDEX IF NOT EXISTS idx_article_entity_instrument
      ON public.article_entity_links(instrument_id) WHERE instrument_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_article_entity_company
      ON public.article_entity_links(company_id) WHERE company_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_article_entity_arbitrage
      ON public.article_entity_links(arbitrage_case_id) WHERE arbitrage_case_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_article_entity_article
      ON public.article_entity_links(article_id);
  `);
}

// 线上反馈 #129：套利导航小红点提醒改为默认关闭（可在「站内通知 → 提醒设置」手动打开）。
// 只改列默认值，不改写任何用户已保存的偏好；已有用户的选择保持不变。
async function migration220ArbitrageBadgeDefaultOff(db) {
  await db.query(`
    ALTER TABLE public.notification_preferences
      ALTER COLUMN arbitrage_unread_badge SET DEFAULT FALSE;
  `);
}

module.exports = {
  // 历史别名：初版按 213 注册，保留导出避免旧工作树/脚本引用断裂
  migration213SecurityHubArticlesPreferences: migration217SecurityHubArticlesPreferences,
  migration217SecurityHubArticlesPreferences,
  migration220ArbitrageBadgeDefaultOff,
};
