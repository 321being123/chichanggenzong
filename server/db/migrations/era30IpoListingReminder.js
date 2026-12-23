'use strict';

// 262：扩展证券事件订阅 CHECK 约束以支持 A 股新股上市提醒（ipo_listing）。
// 仅放宽约束允许值，复用现有 security_event_subscriptions 与站内通知体系，零存量数据改动。
async function migration262IpoListingReminderEventKind(pool) {
  await pool.query(`
    ALTER TABLE public.security_event_subscriptions
      DROP CONSTRAINT IF EXISTS security_event_subscriptions_event_kind_check;
    ALTER TABLE public.security_event_subscriptions
      ADD CONSTRAINT security_event_subscriptions_event_kind_check
      CHECK (event_kind IN ('announcement', 'dividend', 'bond_date', 'ipo_listing'));
  `);
}

module.exports = { migration262IpoListingReminderEventKind };
