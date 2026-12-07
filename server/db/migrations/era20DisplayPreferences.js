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

// 249：扩展用户显示偏好表，按账号主体（users.subject_id）以 JSONB 按作用域保存列表筛选偏好（线上反馈 #224）。
// 仅新增带默认值的列与类型约束，不改写任何存量数据，与 amount_group_size 互不干扰。
async function migration249UserFilterPreferences(pool) {
  await pool.query(`
    ALTER TABLE public.user_display_preferences
      ADD COLUMN IF NOT EXISTS filter_preferences JSONB NOT NULL DEFAULT '{}'::jsonb;
  `);
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conname = 'chk_user_display_preferences_filter_object'
           AND conrelid = 'public.user_display_preferences'::regclass
      ) THEN
        ALTER TABLE public.user_display_preferences
          ADD CONSTRAINT chk_user_display_preferences_filter_object
          CHECK (jsonb_typeof(filter_preferences) = 'object');
      END IF;
    END $$;
  `);
}

module.exports = { migration221UserDisplayPreferences, migration249UserFilterPreferences };
