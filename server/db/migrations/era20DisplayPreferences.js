// 221：用户显示偏好（金额/数量分组位数）。
// 线上反馈 #130：个人中心增加「金额显示设置」，可选千分位或万分位，默认千分位，影响全站金额与数量展示。
// 主键挂 users.subject_id：删号即随外键清理，同名重注册不会继承上一个人的设置。
async function migration221UserDisplayPreferences(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.user_display_preferences (
      subject_id UUID PRIMARY KEY REFERENCES public.users(subject_id) ON DELETE CASCADE,
      amount_group_size SMALLINT NOT NULL DEFAULT 3 CHECK (amount_group_size IN (3, 4)),
      version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

module.exports = { migration221UserDisplayPreferences };
