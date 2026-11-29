// 用户显示偏好：金额/数量分组位数（千分位 3 / 万分位 4）。
// 按账号主体（users.subject_id）单行存储，删号随外键清理；未登录或未设置时默认千分位。
const { pool } = require('./connection');

const DEFAULT_AMOUNT_GROUP_SIZE = 3;
const ALLOWED_GROUP_SIZES = [3, 4];

function normalizeAmountGroupSize(value) {
  const size = Number(value);
  return ALLOWED_GROUP_SIZES.indexOf(size) >= 0 ? size : DEFAULT_AMOUNT_GROUP_SIZE;
}

async function subjectIdOf(username) {
  if (!username) return null;
  const { rows } = await pool.query(
    `SELECT subject_id::text AS subject_id FROM public.users WHERE username = $1 AND status = 'active'`,
    [username]
  );
  return rows[0] && rows[0].subject_id ? rows[0].subject_id : null;
}

async function readDisplayPreferences(username) {
  const subjectId = await subjectIdOf(username);
  if (!subjectId) return { amountGroupSize: DEFAULT_AMOUNT_GROUP_SIZE, version: 0, updatedAt: null };
  const { rows } = await pool.query(
    `SELECT amount_group_size AS "amountGroupSize",
            version::text AS version,
            updated_at AS "updatedAt"
       FROM public.user_display_preferences
      WHERE subject_id = $1`,
    [subjectId]
  );
  if (!rows[0]) return { amountGroupSize: DEFAULT_AMOUNT_GROUP_SIZE, version: 0, updatedAt: null };
  return {
    amountGroupSize: normalizeAmountGroupSize(rows[0].amountGroupSize),
    version: Number(rows[0].version) || 1,
    updatedAt: rows[0].updatedAt,
  };
}

async function saveDisplayPreferences(username, amountGroupSize) {
  const size = normalizeAmountGroupSize(amountGroupSize);
  const subjectId = await subjectIdOf(username);
  if (!subjectId) return { amountGroupSize: DEFAULT_AMOUNT_GROUP_SIZE, version: 0, updatedAt: null };
  const { rows } = await pool.query(
    `INSERT INTO public.user_display_preferences (subject_id, amount_group_size)
     VALUES ($1, $2)
     ON CONFLICT (subject_id) DO UPDATE
       SET amount_group_size = EXCLUDED.amount_group_size,
           version = public.user_display_preferences.version + 1,
           updated_at = now()
     RETURNING amount_group_size AS "amountGroupSize",
               version::text AS version,
               updated_at AS "updatedAt"`,
    [subjectId, size]
  );
  return {
    amountGroupSize: normalizeAmountGroupSize(rows[0].amountGroupSize),
    version: Number(rows[0].version) || 1,
    updatedAt: rows[0].updatedAt,
  };
}

module.exports = {
  DEFAULT_AMOUNT_GROUP_SIZE,
  ALLOWED_GROUP_SIZES,
  normalizeAmountGroupSize,
  readDisplayPreferences,
  saveDisplayPreferences,
};
