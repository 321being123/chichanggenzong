// 用户显示偏好：金额/数量分组位数（千分位 3 / 万分位 4）。
// 按账号主体（users.subject_id）单行存储，删号随外键清理；未登录或未设置时默认千分位。
const { pool } = require('./connection');

const DEFAULT_AMOUNT_GROUP_SIZE = 3;
const ALLOWED_GROUP_SIZES = [3, 4];
const ALLOWED_FILTER_SCOPES = ['bond_list', 'stock_selection'];
const ALLOWED_BOND_LIST_SAFETIES = ['安全', '低风险', '中风险', '高风险', '未评级'];
const ALLOWED_SS_MARKETS = ['CN', 'HK'];
const ALLOWED_SS_STRATEGIES = ['v2', 'graham', 'v1'];
const ALLOWED_SS_PERIODS = ['day', 'week', 'quarter'];
const ALLOWED_SS_VIEW_MODES = ['realtime', 'archive'];
const ALLOWED_SS_STATUSES = ['ALL', 'PASS', 'FAIL', 'PENDING', 'NOT_APPLICABLE', 'RISK'];
const ALLOWED_SS_ORDER_BY = ['rank', 'code'];
const STOCK_SELECTION_ALLOWED_KEYS = new Set([
  'market', 'strategy', 'periodType', 'viewMode', 'filterStatus',
  'orderBy', 'industryCode', 'search', 'schemaVersion',
]);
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

function normalizeStockSelectionFilterPreference(raw) {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '筛选参数格式错误' };
  }
  const unknownKeys = Object.keys(raw).filter(k => !STOCK_SELECTION_ALLOWED_KEYS.has(k));
  if (unknownKeys.length) {
    return { ok: false, error: '包含不支持的选股展示筛选字段（排除规则与仓位设置请走选股设置接口）' };
  }
  const out = { schemaVersion: 1 };
  let hasAny = false;
  const pickEnum = (key, allowed, transform = v => String(v).trim()) => {
    const val = raw[key];
    if (val === null || val === undefined || val === '') {
      out[key] = null;
      return true;
    }
    if (typeof val !== 'string') return false;
    const norm = transform(val);
    if (!allowed.includes(norm)) return false;
    out[key] = norm;
    hasAny = true;
    return true;
  };
  if (!pickEnum('market', ALLOWED_SS_MARKETS, v => v.trim().toUpperCase())) return { ok: false, error: '市场参数无效' };
  if (!pickEnum('strategy', ALLOWED_SS_STRATEGIES, v => v.trim().toLowerCase())) return { ok: false, error: '策略版本参数无效' };
  if (!pickEnum('periodType', ALLOWED_SS_PERIODS, v => v.trim().toLowerCase())) return { ok: false, error: '周期类型参数无效' };
  if (!pickEnum('viewMode', ALLOWED_SS_VIEW_MODES, v => v.trim().toLowerCase())) return { ok: false, error: '视图模式参数无效' };
  if (!pickEnum('filterStatus', ALLOWED_SS_STATUSES, v => v.trim().toUpperCase())) return { ok: false, error: '状态过滤参数无效' };
  if (!pickEnum('orderBy', ALLOWED_SS_ORDER_BY, v => v.trim().toLowerCase())) return { ok: false, error: '排序参数无效' };

  for (const [key, maxLen] of [['industryCode', 32], ['search', 64]]) {
    const val = raw[key];
    if (val === null || val === undefined || val === '') {
      out[key] = null;
      continue;
    }
    if (typeof val !== 'string') return { ok: false, error: `${key} 格式错误` };
    const text = val.trim();
    if (text.length > maxLen) return { ok: false, error: `${key} 长度超限` };
    out[key] = text;
    hasAny = true;
  }
  return { ok: true, value: hasAny ? out : null };
}

function normalizeFilterPreference(scope, raw) {
  if (scope === 'bond_list') return normalizeBondListFilterPreference(raw);
  if (scope === 'stock_selection') return normalizeStockSelectionFilterPreference(raw);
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
  if (!subjectId) return { scope, filters: null, version: 0, revision: 0, updatedAt: null };
  const { rows } = await pool.query(
    `SELECT filter_preferences -> $2::text AS pref,
            COALESCE((filter_revisions ->> $2::text)::int, 0) AS scope_revision,
            version::text AS version,
            updated_at AS "updatedAt"
       FROM public.user_display_preferences
      WHERE subject_id = $1`,
    [subjectId, scope]
  );
  if (!rows[0] || !rows[0].pref) {
    return {
      scope,
      filters: null,
      version: rows[0] ? (Number(rows[0].version) || 1) : 0,
      revision: rows[0] ? (Number(rows[0].scope_revision) || 0) : 0,
      updatedAt: rows[0] ? rows[0].updatedAt : null,
    };
  }
  const normalized = normalizeFilterPreference(scope, rows[0].pref);
  return {
    scope,
    filters: normalized.ok ? normalized.value : null,
    version: Number(rows[0].version) || 1,
    revision: Number(rows[0].scope_revision) || 0,
    updatedAt: rows[0].updatedAt,
  };
}

async function saveFilterPreference(username, scope, rawFilters, options = {}) {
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
  if (!subjectId) return { scope, filters: null, version: 0, revision: 0, updatedAt: null };

  const hasExpectedRevision = options && options.expectedRevision !== undefined && options.expectedRevision !== null;
  const expectedRevision = hasExpectedRevision ? Number(options.expectedRevision) : null;
  if (hasExpectedRevision && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
    const err = new Error('expectedRevision 必须为非负整数');
    err.statusCode = 400;
    throw err;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO public.user_display_preferences (subject_id, filter_preferences, filter_revisions)
       VALUES ($1, '{}'::jsonb, '{}'::jsonb)
       ON CONFLICT (subject_id) DO NOTHING`,
      [subjectId]
    );
    const curRes = await client.query(
      `SELECT filter_preferences -> $2::text AS pref,
              COALESCE((filter_revisions ->> $2::text)::int, 0) AS scope_revision,
              version::text AS version,
              updated_at AS "updatedAt"
         FROM public.user_display_preferences
        WHERE subject_id = $1
        FOR UPDATE`,
      [subjectId, scope]
    );
    const currentRev = Number(curRes.rows[0] && curRes.rows[0].scope_revision) || 0;
    if (hasExpectedRevision && currentRev !== expectedRevision) {
      await client.query('ROLLBACK');
      const err = new Error('筛选偏好已在其他设备更新，请重新读取后再保存');
      err.statusCode = 409;
      err.code = 'FILTER_PREFERENCE_REVISION_CONFLICT';
      err.currentRevision = currentRev;
      err.currentFilters = curRes.rows[0] ? curRes.rows[0].pref : null;
      throw err;
    }

    const nextRev = currentRev + 1;
    let savedRow;
    if (normalized.value === null) {
      const { rows } = await client.query(
        `UPDATE public.user_display_preferences
            SET filter_preferences = COALESCE(filter_preferences, '{}'::jsonb) - $2::text,
                filter_revisions = jsonb_set(COALESCE(filter_revisions, '{}'::jsonb), ARRAY[$2::text], to_jsonb($3::int), true),
                version = version + 1,
                updated_at = now()
          WHERE subject_id = $1
         RETURNING version::text AS version, updated_at AS "updatedAt"`,
        [subjectId, scope, nextRev]
      );
      savedRow = rows[0];
    } else {
      const { rows } = await client.query(
        `UPDATE public.user_display_preferences
            SET filter_preferences = jsonb_set(COALESCE(filter_preferences, '{}'::jsonb), ARRAY[$2::text], $3::jsonb, true),
                filter_revisions = jsonb_set(COALESCE(filter_revisions, '{}'::jsonb), ARRAY[$2::text], to_jsonb($4::int), true),
                version = version + 1,
                updated_at = now()
          WHERE subject_id = $1
         RETURNING filter_preferences -> $2::text AS pref, version::text AS version, updated_at AS "updatedAt"`,
        [subjectId, scope, JSON.stringify(normalized.value), nextRev]
      );
      savedRow = rows[0];
    }
    await client.query('COMMIT');
    return {
      scope,
      filters: normalized.value === null ? null : ((savedRow && savedRow.pref) || normalized.value),
      version: Number(savedRow && savedRow.version) || 1,
      revision: nextRev,
      updatedAt: savedRow ? savedRow.updatedAt : null,
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = {
  DEFAULT_AMOUNT_GROUP_SIZE,
  ALLOWED_GROUP_SIZES,
  ALLOWED_FILTER_SCOPES,
  ALLOWED_BOND_LIST_SAFETIES,
  normalizeAmountGroupSize,
  normalizeBondListFilterPreference,
  normalizeStockSelectionFilterPreference,
  normalizeFilterPreference,
  readDisplayPreferences,
  saveDisplayPreferences,
  readFilterPreference,
  saveFilterPreference,
};
