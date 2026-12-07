// 用户显示偏好：金额/数量分组位数（千分位 3 / 万分位 4）。
// 按账号主体（users.subject_id）单行存储，删号随外键清理；未登录或未设置时默认千分位。
const { pool } = require('./connection');

const DEFAULT_AMOUNT_GROUP_SIZE = 3;
const ALLOWED_GROUP_SIZES = [3, 4];
const ALLOWED_FILTER_SCOPES = ['bond_list'];
const ALLOWED_BOND_LIST_SAFETIES = ['安全', '低风险', '中风险', '高风险', '未评级'];
const BOND_LIST_NUMERIC_KEYS = [
  'priceMin', 'priceMax', 'remainMax', 'capRatioMax', 'debtRatioMax',
  'premiumMax', 'ytmMin', 'yearsMin', 'yearsMax',
];
const BOND_LIST_ALLOWED_KEYS = new Set([
  ...BOND_LIST_NUMERIC_KEYS,
  'selectedRatings',
  'selectedSafeties',
  'histLow',
  'schemaVersion',
]);

function normalizeAmountGroupSize(value) {
  const size = Number(value);
  return ALLOWED_GROUP_SIZES.indexOf(size) >= 0 ? size : DEFAULT_AMOUNT_GROUP_SIZE;
}

function normalizeBondListFilterPreference(raw) {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '筛选参数格式错误' };
  }
  const unknownKeys = Object.keys(raw).filter(k => !BOND_LIST_ALLOWED_KEYS.has(k));
  if (unknownKeys.length) {
    return { ok: false, error: '包含不支持的筛选字段' };
  }
  const out = { schemaVersion: 1 };
  let hasAny = false;
  for (const key of BOND_LIST_NUMERIC_KEYS) {
    const val = raw[key];
    if (val === null || val === undefined || val === '') {
      out[key] = null;
      continue;
    }
    if (typeof val === 'boolean' || typeof val === 'object') {
      return { ok: false, error: '数值筛选条件无效' };
    }
    const num = Number(val);
    if (!Number.isFinite(num) || Math.abs(num) > 1e9) {
      return { ok: false, error: '数值筛选条件超出合理范围' };
    }
    out[key] = num;
    hasAny = true;
  }

  if (raw.selectedRatings === null || raw.selectedRatings === undefined) {
    out.selectedRatings = null;
  } else {
    if (!Array.isArray(raw.selectedRatings) || raw.selectedRatings.length > 50) {
      return { ok: false, error: '评级筛选项格式错误' };
    }
    const seen = new Set();
    const list = [];
    for (const item of raw.selectedRatings) {
      if (typeof item !== 'string') return { ok: false, error: '评级筛选项格式错误' };
      const text = item.trim();
      if (!text || text.length > 24) return { ok: false, error: '评级筛选项长度无效' };
      if (!seen.has(text)) {
        seen.add(text);
        list.push(text);
      }
    }
    out.selectedRatings = list;
    hasAny = true;
  }

  if (raw.selectedSafeties === null || raw.selectedSafeties === undefined) {
    out.selectedSafeties = null;
  } else {
    if (!Array.isArray(raw.selectedSafeties) || raw.selectedSafeties.length > ALLOWED_BOND_LIST_SAFETIES.length) {
      return { ok: false, error: '安全性筛选项格式错误' };
    }
    const picked = new Set();
    for (const item of raw.selectedSafeties) {
      if (typeof item !== 'string') return { ok: false, error: '安全性筛选项格式错误' };
      const text = item.trim();
      if (!ALLOWED_BOND_LIST_SAFETIES.includes(text)) {
        return { ok: false, error: '安全性筛选项包含非法等级' };
      }
      picked.add(text);
    }
    if (picked.size === ALLOWED_BOND_LIST_SAFETIES.length) {
      out.selectedSafeties = null;
    } else {
      out.selectedSafeties = ALLOWED_BOND_LIST_SAFETIES.filter(s => picked.has(s));
      hasAny = true;
    }
  }

  if (raw.histLow !== undefined && typeof raw.histLow !== 'boolean') {
    return { ok: false, error: '历史新低筛选项必须为布尔值' };
  }
  out.histLow = Boolean(raw.histLow);
  if (out.histLow) hasAny = true;

  return { ok: true, value: hasAny ? out : null };
}

function normalizeFilterPreference(scope, raw) {
  if (scope === 'bond_list') return normalizeBondListFilterPreference(raw);
  return { ok: false, error: '不支持的筛选偏好作用域' };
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

async function readFilterPreference(username, scope) {
  if (!ALLOWED_FILTER_SCOPES.includes(scope)) return null;
  const subjectId = await subjectIdOf(username);
  if (!subjectId) return { scope, filters: null, version: 0, updatedAt: null };
  const { rows } = await pool.query(
    `SELECT filter_preferences -> $2::text AS pref,
            version::text AS version,
            updated_at AS "updatedAt"
       FROM public.user_display_preferences
      WHERE subject_id = $1`,
    [subjectId, scope]
  );
  if (!rows[0] || !rows[0].pref) {
    return { scope, filters: null, version: rows[0] ? (Number(rows[0].version) || 1) : 0, updatedAt: rows[0] ? rows[0].updatedAt : null };
  }
  const normalized = normalizeFilterPreference(scope, rows[0].pref);
  return {
    scope,
    filters: normalized.ok ? normalized.value : null,
    version: Number(rows[0].version) || 1,
    updatedAt: rows[0].updatedAt,
  };
}

async function saveFilterPreference(username, scope, rawFilters) {
  if (!ALLOWED_FILTER_SCOPES.includes(scope)) {
    const err = new Error('不支持的筛选偏好作用域');
    err.statusCode = 400;
    throw err;
  }
  const normalized = normalizeFilterPreference(scope, rawFilters);
  if (!normalized.ok) {
    const err = new Error(normalized.error || '筛选参数格式错误');
    err.statusCode = 400;
    throw err;
  }
  const subjectId = await subjectIdOf(username);
  if (!subjectId) return { scope, filters: null, version: 0, updatedAt: null };
  if (normalized.value === null) {
    const { rows } = await pool.query(
      `INSERT INTO public.user_display_preferences (subject_id, filter_preferences)
       VALUES ($1, '{}'::jsonb)
       ON CONFLICT (subject_id) DO UPDATE
         SET filter_preferences = COALESCE(public.user_display_preferences.filter_preferences, '{}'::jsonb) - $2::text,
             version = public.user_display_preferences.version + 1,
             updated_at = now()
       RETURNING version::text AS version,
                 updated_at AS "updatedAt"`,
      [subjectId, scope]
    );
    return {
      scope,
      filters: null,
      version: Number(rows[0].version) || 1,
      updatedAt: rows[0].updatedAt,
    };
  }
  const { rows } = await pool.query(
    `INSERT INTO public.user_display_preferences (subject_id, filter_preferences)
     VALUES ($1, jsonb_build_object($2::text, $3::jsonb))
     ON CONFLICT (subject_id) DO UPDATE
       SET filter_preferences = jsonb_set(
             COALESCE(public.user_display_preferences.filter_preferences, '{}'::jsonb),
             ARRAY[$2::text],
             $3::jsonb,
             true
           ),
           version = public.user_display_preferences.version + 1,
           updated_at = now()
     RETURNING filter_preferences -> $2::text AS pref,
               version::text AS version,
               updated_at AS "updatedAt"`,
    [subjectId, scope, JSON.stringify(normalized.value)]
  );
  return {
    scope,
    filters: rows[0] && rows[0].pref ? rows[0].pref : normalized.value,
    version: Number(rows[0].version) || 1,
    updatedAt: rows[0].updatedAt,
  };
}

module.exports = {
  DEFAULT_AMOUNT_GROUP_SIZE,
  ALLOWED_GROUP_SIZES,
  ALLOWED_FILTER_SCOPES,
  ALLOWED_BOND_LIST_SAFETIES,
  normalizeAmountGroupSize,
  normalizeBondListFilterPreference,
  normalizeFilterPreference,
  readDisplayPreferences,
  saveDisplayPreferences,
  readFilterPreference,
  saveFilterPreference,
};
