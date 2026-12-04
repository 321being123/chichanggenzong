// ========== 导入 / 扫码上传 / AI 识别路由 ==========
// 注意：本路由挂载在根路径 '/'，同时承接 /api/* 与 /m/*（手机上传页）
const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const router = express.Router();
const { safeParseExcel } = require('../services/excelSafe');
const asyncHandler = require('../middleware/async');
const { requireLogin, assertOwnership } = require('../middleware/auth');
const rateLimit = require('../middleware/rateLimit');
const { assertSafeUrl, fetchSafeAi } = require('../services/ai');
const { isVisionModelAllowed, getConfiguredVisionModel } = require('../config');
const { getActiveSorted, recordStatus } = require('../services/aiModels');
const { visionUploadTokens, TOKEN_TTL, setVisionToken, mobileUploadHtml, consumeVisionToken, saveVisionBatch, isExpired } = require('../services/vision');
const { upsertIndexPoints } = require('../db');
const normalizeCode = require('../../public/js/code-classify.js').normalizeCode;
const { normalizeImportedItems } = require('../services/securityIdentity');
const { cleanseImportedItems, finalizeImportedItems, attachIdentityConflictValidation, stripImportMarketHints } = require('../services/importCleanse');

// 图片校验：仅接受图片 MIME + 文件魔数，解码后不超过 6MiB（与前端/手机端同一容量边界，方案 4.3 第 3 条）；返回错误信息字符串或 null
function validateImage(image) {
  if (!image) return '缺少图片';
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.*)$/.exec(image);
  if (!m) return '仅支持图片文件';
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch (e) { return '图片数据损坏'; }
  if (buf.length > 6 * 1024 * 1024) return '图片过大（上限 6MB），请重新截图或分批上传';
  // 魔数校验：仅放行 PNG / JPEG / GIF，拒绝伪造 MIME 的非图片内容（P1-7）
  const ok = (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) // PNG
    || (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) // JPEG
    || (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46); // GIF
  if (!ok) return '不支持的图片格式';
  return null;
}

// 模型白名单（P1-7）：客户端不得任意指定高成本模型，仅放行服务端许可者，否则用默认模型
function pickVisionModel(model) {
  const fallback = getConfiguredVisionModel();
  if (isVisionModelAllowed(model)) return model;
  return fallback;
}

const RETRYABLE_AI_STATUS = new Set([502, 503, 504]);

async function fetchAiWithRetry(endpoint, options, fetchImpl = fetch, delays = [1000, 2500], extraHosts = []) {
  let lastError;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const response = await fetchSafeAi(endpoint, { ...options, signal: AbortSignal.timeout(60000) }, extraHosts, fetchImpl);
      if (!RETRYABLE_AI_STATUS.has(response.status) || attempt === delays.length) return response;
    } catch (e) {
      lastError = e;
      if (attempt === delays.length) throw e;
    }
    await new Promise(resolve => setTimeout(resolve, delays[attempt]));
  }
  throw lastError || new Error('AI服务暂不可用');
}

// ========== 多模型兜底调用 ==========
// 按后台配置（platform_config.ai_models）的顺序依次尝试，失败自动换下一个，全部失败才抛错；
// 后台无配置时回退 .env 的 VISION_*（保持旧行为）。clientModel 仅在 .env 回退时经白名单生效。
// opts.wantMeta=true 时返回 { content, finishReason, usage }（供识别路由判断输出截断）；
// 默认仍返回文本，保持旧调用方兼容。
async function callAiFallback(messages, maxTokens, clientModel, opts) {
  const envEndpoint = process.env.VISION_API_URL || 'https://apihub.agnes-ai.com/v1/chat/completions';
  let models = [];
  try { models = await getActiveSorted(); } catch (e) { /* DB 异常时走 .env 回退 */ }
  if (!models.length) {
    models = [{ id: '', model: pickVisionModel(clientModel), apiUrl: envEndpoint, apiKey: process.env.VISION_API_KEY }];
  }
  // 后台配置的域名并入 SSRF 白名单（HTTPS/私网/回环校验仍然生效）
  const dbHosts = models.map(function (m) {
    try { return new URL(m.apiUrl || envEndpoint).hostname.toLowerCase(); } catch (e) { return ''; }
  }).filter(Boolean);

  let lastErr = null;
  for (const m of models) {
    const endpoint = m.apiUrl || envEndpoint;
    const t0 = Date.now();
    try {
      assertSafeUrl(endpoint, dbHosts);
      const response = await fetchAiWithRetry(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + (m.apiKey || process.env.VISION_API_KEY)
        },
        body: JSON.stringify({ model: m.model, messages: messages, max_tokens: maxTokens, temperature: 0 })
      }, fetch, [1000, 2500], dbHosts);
      if (!response.ok) {
        const errText = await response.text();
        throw new Error(response.status + ' ' + String(errText).slice(0, 200));
      }
      const result = await response.json();
      // agnès 推理模型可能把答案放在 reasoning_content 而 content 为空（图片识别场景），双字段兜底
      const choice = result.choices?.[0] || {};
      const msg = choice.message || {};
      const content = msg.content || msg.reasoning_content || '[]';
      if (m.id) recordStatus(m.id, true, '', Date.now() - t0);
      if (opts && opts.wantMeta) {
        return { content: content, finishReason: choice.finish_reason || null, usage: result.usage || null };
      }
      return content;
    } catch (e) {
      lastErr = e;
      if (m.id) recordStatus(m.id, false, e.message, Date.now() - t0);
    }
  }
  throw new Error('所有大模型暂不可用（已尝试 ' + models.length + ' 个），请在管理后台「大模型配置」检查。最后错误: ' + (lastErr ? lastErr.message : '未知'));
}

// 限制解析后的表格规模，防止超大表格撑爆内存 / AI token
function trimSheetRows(rows, maxRows, maxCols, maxCell) {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, maxRows).map(function (r) {
    const arr = Array.isArray(r) ? r : [];
    return arr.slice(0, maxCols).map(function (c) {
      const s = String(c == null ? '' : c);
      return s.length > maxCell ? s.slice(0, maxCell) : s;
    });
  });
}

// 生成上传token（限流，防止二维码被频繁刷取）
router.post('/api/vision-token', requireLogin, rateLimit({ prefix: 'vtoken', windowMs: 60000, max: 10, message: '生成二维码过于频繁，请稍后再试' }), async (req, res) => {
  try {
    const token = crypto.randomBytes(16).toString('hex');
    setVisionToken(token, { images: [], createdAt: Date.now(), username: req.session.user });
    const url = `${req.protocol}://${req.get('host')}/m/upload/${token}`;
    const qr = await QRCode.toDataURL(url, { width: 160, margin: 1 });
    res.json({ token, qr });
  } catch (e) {
    res.status(500).json({ error: '生成二维码失败: ' + e.message });
  }
});

// 手机上传页面（即时检查过期，不只依赖每分钟清扫）
router.get('/m/upload/:token', (req, res) => {
  const { token } = req.params;
  const entry = visionUploadTokens.get(token);
  if (!entry || isExpired(entry)) {
    return res.status(404).send('<h2 style="text-align:center;padding:40px;color:#d93025;">二维码已过期，请刷新电脑端页面重新生成</h2>');
  }
  res.set('Content-Type', 'text/html; charset=utf-8').send(mobileUploadHtml(token));
});

// 手机端上传图片（限流：按 token/IP，防止重复刷传）
// 兼容旧 { image } 单图（转单元素数组）；新 { images } 整批原子写入，同批次重传可复用，内容不同报冲突。
router.post('/api/vision-upload/:token', rateLimit({ prefix: 'vupload', windowMs: 60000, max: 30, getKey: (r) => r.params.token || r.ip, message: '上传过于频繁，请稍后再试' }), (req, res) => {
  const { token } = req.params;
  const body = req.body || {};
  const images = Array.isArray(body.images) ? body.images : (body.image ? [body.image] : []);
  if (images.length === 0) return res.status(400).json({ ok: false, error: '缺少图片' });
  for (const img of images) {
    const imgErr = validateImage(img);
    if (imgErr) return res.status(400).json({ ok: false, error: imgErr });
  }
  const result = saveVisionBatch(token, images);
  if (!result.ok) {
    const status = result.code === 'expired' ? 404
      : result.code === 'forbidden' ? 403
      : result.code === 'conflict' ? 409 : 400;
    return res.status(status).json({ ok: false, error: result.error, code: result.code });
  }
  res.json({ ok: true, count: images.length, reused: !!result.reused });
});

// 电脑端轮询检测（返回整批 images；旧 image 仅在一张时提供）
router.get('/api/vision-check/:token', requireLogin, (req, res) => {
  const r = consumeVisionToken(req.params.token, req.session.user);
  if (r.forbidden) return res.status(403).json({ error: '无权访问该上传', expired: false });
  res.json({ images: r.images, image: r.images.length === 1 ? r.images[0] : null, count: r.images.length, expired: r.expired });
});

// ========== 识别输出完整性判定 ==========
// 区分：明确空数组 / 输出截断 / JSON 错误 / 结构错误。错误不当作零条成功，不提交可疑半截数组。
function parseModelItems(content, finishReason) {
  const text = String(content == null ? '' : content);
  const truncated = finishReason === 'length';
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  if (!jsonMatch) {
    return {
      status: truncated ? 'truncated' : (text.trim() ? 'bad_json' : 'empty_output'),
      message: truncated ? '识别输出被截断，建议分段截图后重试'
        : text.trim() ? '识别结果不是可解析的 JSON 数组，请重试' : '模型没有返回内容，请重试'
    };
  }
  let parsed;
  try { parsed = JSON.parse(jsonMatch[0]); }
  catch (e) {
    return {
      status: truncated ? 'truncated' : 'bad_json',
      message: truncated ? '识别输出被截断（JSON 不完整），建议分段截图后重试' : '识别结果 JSON 解析失败，请重试'
    };
  }
  if (!Array.isArray(parsed)) {
    return { status: 'bad_shape', message: '识别结果结构异常（不是数组），请重试' };
  }
  if (parsed.length === 0) {
    return { status: 'empty', message: '未识别出交易或持仓记录' };
  }
  return { status: 'ok', items: parsed, finishReason: finishReason || null };
}

// 图片识别指令（方案 4.1）：字段扩充（成本/币种/市值/单位/市场提示）、数值格式硬约束、
// 代码原样提取、成本与市价分开、零/负成本合法、缺失成本填 null 不拿市价冒充。
const VISION_PARSE_PROMPT = '请分析这张图片。如果是交易截图，提取所有交易记录及每笔交易对应的税费明细；如果是持仓截图，提取所有持仓记录。请判断每一行是交易还是持仓，返回统一JSON数组。每个元素必须包含 kind 字段：交易为 "trade"，持仓为 "position"。\n' +
  '数值硬约束：所有数值字段只输出 JSON number 或 null，不带货币符号、千分位逗号或单位文字；成本价允许 0 和负数（做T摊薄为负是正常的）；数量原样提取为数字，不取整、不取绝对值、不擅自换单位，数量单位单独放 quantity_unit 字段（只填 股/张/手/份 之一，看不出填 null）。\n' +
  '证券代码原样提取为字符串：保留前导零、H 等字母前缀和交易所后缀，不补位、不改市场；若截图仅显示证券名称而没有代码，code 填 "" 保留 name。另输出 market_hint（只填 HK/SH/SZ/BJ 之一，看不出填 null）和 hk_connect（布尔值：若该行带有「沪港通」「深港通」「港股通」标签则填 true，否则填 false；带有港股通标签时 market_hint 填 "HK"）。\n' +
  '币种 currency 只填 "CNY"、"HKD" 或 null：按明确币种文字或符号判断（HK$/HKD/港币 为 HKD，人民币/RMB 为 CNY）；单独"¥"不足以确认，其他币种或判断不了填 null，禁止猜。\n' +
  '交易字段：code、name、price(成交价格)、quantity、quantity_unit、amount(成交金额，没有则用 price 乘 quantity)、direction(buy 或 sell)、date(交易日期YYYY-MM-DD，没有则留空)、currency、commission(佣金，未显示为null)、stamp_tax(印花税，未显示为null)、transfer_fee(过户费，未显示为null)、other_fee(其他费用；截图只有合计费用且无法拆分时填这里，未显示为null)。截图直接显示费率时还要返回 commission_rate、stamp_tax_rate、transfer_fee_rate、other_fee_rate（百分比显示值，例如万1.3返回0.013），未显示为 null；截图显示最低佣金时返回 commission_min，否则为 null。\n' +
  '持仓字段：code、name、cost(成本价，缺失填 null)、avg_buy_price(买入均价，缺失填 null)、market_price(当前市价，缺失填 null)、market_value(市值，缺失填 null)、quantity、quantity_unit、currency、date(截图日期YYYY-MM-DD，没有则留空)。成本与市价是两个不同的数：成本允许 0 和负数；没有成本价就填 null，禁止用市价冒充成本。\n' +
  '格式示例：[{"kind":"position","code":"H02688","name":"新奥能源","cost":41.2,"avg_buy_price":null,"market_price":45.6,"market_value":45600,"quantity":1000,"quantity_unit":"股","currency":"HKD","date":"2026-10-25","market_hint":"HK"},{"kind":"trade","code":"000001","name":"平安银行","price":12.34,"quantity":100,"quantity_unit":"股","amount":1234,"direction":"buy","date":"2026-07-09","currency":"CNY","commission":5,"stamp_tax":0,"transfer_fee":0.01,"other_fee":0,"commission_rate":null,"stamp_tax_rate":null,"transfer_fee_rate":null,"other_fee_rate":null,"commission_min":null,"market_hint":"SZ"}]\n' +
  '如果无法识别返回空数组[]。只返回JSON数组，不要任何其他文字。';

// ========== 按证券名称搜索/自动识别代码（#191：交易录入、新增持仓与智能导入共用，只读） ==========
router.get('/api/securities/resolve-name', requireLogin, asyncHandler(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ items: [], matched: null, ambiguous: false });
  const { searchSecuritiesByName, resolveSecurityByName } = require('../services/securityIdentity');
  const marketHint = String(req.query.marketHint || '').trim();
  const [items, resolved] = await Promise.all([
    searchSecuritiesByName(q, { limit: 10 }),
    resolveSecurityByName(q, { marketHint }),
  ]);
  res.json({ items, matched: resolved.matched, ambiguous: resolved.ambiguous });
}));

// ========== AI视觉识别截图（交易/持仓自动识别，支持单图；多图由前端逐图调用本接口） ==========
router.post('/api/vision-parse', requireLogin, rateLimit({ prefix: 'ai', windowMs: 60000, max: 10, message: 'AI 识别请求过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  try {
    const { image, model } = req.body;
    if (!image) return res.status(400).json({ error: '请上传图片' });
    const imgErr = validateImage(image);
    if (imgErr) return res.status(400).json({ error: imgErr });

    // max_tokens 仅调整本路由输出预算（方案 4.1 第 5 条），不动模型/供应商/密钥配置。
    const aiResult = await callAiFallback([{
          role: 'user',
          content: [
            { type: 'text', text: VISION_PARSE_PROMPT },
            { type: 'image_url', image_url: { url: image } }
          ]
        }], 6000, model, { wantMeta: true });

    const outcome = parseModelItems(aiResult.content, aiResult.finishReason);
    if (outcome.status !== 'ok') {
      // 错误/截断不当作零条成功
      return res.json({ items: [], parse: { status: outcome.status, message: outcome.message } });
    }

    const { items: cleaned } = cleanseImportedItems(outcome.items);
    const normalized = await normalizeImportedItems(cleaned);
    const items = finalizeImportedItems(normalized);
    res.json({ items: items, parse: { status: 'ok', finishReason: outcome.finishReason || null, rawCount: outcome.items.length } });
  } catch (e) {
    res.json({ error: '识别失败: ' + e.message });
  }
}));

// ========== Excel 结构化直解析（表头规则命中时优先，不走大模型） ==========
// 目的：持仓历史/对账单等表头清晰的 Excel 直接按列提取，避免依赖大模型识别；
// 规则未命中返回 null，由调用方回退到大模型识别。
function normHeaderCell(h) {
  return String(h == null ? '' : h)
    .replace(/[（(].*?[)）]/g, '')   // 去掉括号内注释（如 数量(股)）
    .replace(/\s+/g, '')
    .toLowerCase();
}
const EXCEL_HINTS = {
  code: ['代码', 'code', '证券编码'],
  name: ['名称', 'name'],
  price: ['价格', '成交价', '均价', '成本价', '买入均价', '成本'],
  qty: ['数量', '成交量', '持仓数量', '股票余额', '总余额', '余额', 'quantity', 'qty'],
  dir: ['买卖', '方向', '操作', '委托'],
  date: ['日期', '时间', 'date'],
  amount: ['金额', 'amount', '发生金额']
};
function detectExcelMapping(headers) {
  const map = {};
  headers.forEach(function (h, i) {
    const n = normHeaderCell(h);
    if (!n) return;
    Object.keys(EXCEL_HINTS).forEach(function (key) {
      if (map[key] !== undefined) return;
      if (EXCEL_HINTS[key].some(function (k) { return n === k || n.indexOf(k) >= 0; })) map[key] = i;
    });
  });
  return map;
}
// 数值单元格清洗：支持千分位逗号、带单位/符号（"1,234.56"、"100股"、"12.34元"），无法识别返回 NaN
function parseNumericCell(v) {
  if (v == null) return NaN;
  if (typeof v === 'number') return v;
  const s = String(v).replace(/,/g, '').trim();
  const m = s.match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : NaN;
}
// 日期单元格归一化为 YYYY-MM-DD（支持 ISO/斜杠/点/中文/英文格式），无法识别返回原串
function normalizeDateCell(v) {
  if (v == null || v === '') return '';
  if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  const s = String(v).trim();
  if (!s) return '';
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return m[1] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[3]).padStart(2, '0');
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/); // 美式 1/15/2024
  if (m) return m[3] + '-' + String(m[1]).padStart(2, '0') + '-' + String(m[2]).padStart(2, '0');
  const cn = s.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日?/);
  if (cn) return cn[1] + '-' + String(cn[2]).padStart(2, '0') + '-' + String(cn[3]).padStart(2, '0');
  const dt = new Date(s);
  if (!isNaN(dt.getTime())) return dt.toISOString().slice(0, 10);
  return s;
}
// 命中「代码+名称+价格+数量」核心列 → 按列直接提取 items；否则返回 null
function buildStructuredItems(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return null;
  const headers = rows[0].map(normHeaderCell);
  const m = detectExcelMapping(headers);
  if (m.code === undefined || m.name === undefined || m.price === undefined || m.qty === undefined) return null;
  // 有方向列（买卖/方向/操作/委托）→ 交易；否则视为持仓
  const kind = m.dir !== undefined ? 'trade' : 'position';
  const items = [];
  for (let i = 1; i < rows.length; i++) {
    const r = Array.isArray(rows[i]) ? rows[i] : [];
    const get = function (key) { return m[key] !== undefined ? r[m[key]] : null; };
    const rawCode = String(get('code') == null ? '' : get('code')).replace(/\s+/g, '');
    if (!rawCode) continue;
    const stripped = stripImportMarketHints(rawCode);
    const code = stripped.code;
    const name = String(get('name') == null ? '' : get('name')).trim();
    const price = parseNumericCell(get('price'));
    const qty = parseNumericCell(get('qty'));
    if (!isFinite(price) || !isFinite(qty)) continue;
    const normCode = normalizeCode(code, name);
    const item = {
      kind: kind,
      code: normCode,
      raw_code: stripped.hint === 'HK' ? (normCode + '.HK') : rawCode,
      name: name || code,
      price: price,
      quantity: qty,
    };
    if (kind === 'trade') {
      const dirRaw = String(get('dir') == null ? '' : get('dir'));
      item.direction = /卖|卖出|sell/i.test(dirRaw) ? 'sell' : 'buy';
      const d = normalizeDateCell(get('date'));
      if (d) item.date = d;
      if (m.amount !== undefined) {
        const amt = parseNumericCell(get('amount'));
        if (isFinite(amt)) item.amount = amt;
      }
    }
    items.push(item);
  }
  return items.length ? items : null;
}

// ========== Excel 导入解析（结构化直解析优先，其次大模型，交易/持仓自动识别）==========
router.post('/api/excel-parse', requireLogin, rateLimit({ prefix: 'ai', windowMs: 60000, max: 10, message: 'Excel 解析请求过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  try {
    const { file, model } = req.body;
    if (!file) return res.status(400).json({ error: '请上传Excel文件' });

    const base64Data = file.split(',')[1] || file;
    const buffer = Buffer.from(base64Data, 'base64');
    if (buffer.length > 10 * 1024 * 1024) return res.status(413).json({ error: 'Excel 文件过大（解压上限 10MB）' });
    // 在隔离子进程中解析（魔数/ZipBomb/超时已在 worker 内防护）
    let parsed;
    try { parsed = await safeParseExcel(base64Data, { mode: 'first' }); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    const rows = parsed.rows;

    if (!rows || rows.length === 0) {
      return res.json({ items: [] });
    }

    // 结构化直解析优先：表头清晰的（持仓历史/对账单等）直接提取，不走大模型
    const structured = buildStructuredItems(rows);
    if (structured) return res.json({ items: attachIdentityConflictValidation(await normalizeImportedItems(structured)) });

    // AI 输入截断，避免超大表格放大 token 成本（最多约 5 万字符）
    const rowsJson = JSON.stringify(rows);
    const rowsPayload = rowsJson.length > 50000 ? rowsJson.slice(0, 50000) : rowsJson;

    const content = await callAiFallback([{
          role: 'user',
          content: '以下是从Excel中提取的原始数据（第一行为表头）。请先判断这是交易明细表还是持仓表，然后逐行识别。对每一行，必须返回 kind 字段：交易为 "trade"，持仓为 "position"。\n' +
            '数值硬约束：数值只输出 JSON number 或 null，不带货币符号、千分位逗号或单位文字；成本价允许 0 和负数；数量原样提取为数字，不取整、不取绝对值，数量单位单独放 quantity_unit（只填 股/张/手/份 之一，看不出填 null）。\n' +
            '证券代码必须作为字符串返回并保留前导零（如 000001），不补位、不改市场；另输出 market_hint（只填 HK/SH/SZ/BJ 之一，看不出填 null）。\n' +
            '币种 currency 只填 "CNY"、"HKD" 或 null：按明确币种文字判断（HK$/HKD/港币 为 HKD，人民币/RMB 为 CNY）；判断不了填 null，禁止猜。\n' +
            '交易字段：code、name、price(成交价格)、quantity、quantity_unit、direction(buy 或 sell)、date(交易日期YYYY-MM-DD，没有则留空)、currency。\n' +
            '持仓字段：code、name、quantity(持仓数量，优先取"股票余额/持仓数量/总余额")、quantity_unit、cost(成本价，缺失填 null)、avg_buy_price(买入均价，缺失填 null)、market_price(市价，缺失填 null)、currency。成本与市价分开：成本允许 0 和负数；没有成本价填 null，禁止用市价冒充成本。\n' +
            '格式示例：[{"kind":"trade","code":"000001","name":"平安银行","price":12.34,"quantity":100,"quantity_unit":"股","direction":"buy","date":"2026-07-09","currency":"CNY"},{"kind":"position","code":"000001","name":"平安银行","cost":12.34,"avg_buy_price":null,"market_price":13.2,"quantity":100,"quantity_unit":"股","currency":"CNY"}]。如果无法识别返回空数组[]。只返回JSON数组，不要任何其他文字。\n\n' + rowsPayload
        }], 4000, model, { wantMeta: true });

    const outcome = parseModelItems(content.content, content.finishReason);
    if (outcome.status !== 'ok') {
      return res.json({ items: [], parse: { status: outcome.status, message: outcome.message } });
    }

    const { items: cleaned } = cleanseImportedItems(outcome.items);
    const items = finalizeImportedItems(await normalizeImportedItems(cleaned));
    res.json({ items: items, parse: { status: 'ok', rawCount: outcome.items.length } });
  } catch (e) {
    res.json({ error: '解析失败: ' + e.message });
  }
}));

// ========== 导入历史净值数据（大模型识别，允许缺字段） → 回填 navHistory 历史段 ==========
router.post('/api/excel-history-parse', requireLogin, rateLimit({ prefix: 'ai', windowMs: 60000, max: 10, message: 'Excel 解析请求过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  try {
    const { file } = req.body;
    if (!file) return res.status(400).json({ error: '请上传Excel文件' });
    const base64Data = file.split(',')[1] || file;
    const buffer = Buffer.from(base64Data, 'base64');
    if (buffer.length > 10 * 1024 * 1024) return res.status(413).json({ error: 'Excel 文件过大（解压上限 10MB）' });
    // 在隔离子进程中解析（魔数/ZipBomb/超时已在 worker 内防护）
    let parsed;
    try { parsed = await safeParseExcel(base64Data, { mode: 'contains', contains: '资金' }); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    const { sheetNames, rows } = parsed;
    if (!rows || rows.length < 2) return res.json({ headers: [], rows: [], total: 0 });
    // 限制规模后返回原始表头与数据行，由前端做"精确匹配/手动匹配"，避免任何猜测导致数据错配或丢行
    const headerCells = (rows[0] || []).map(function (h) { return String(h == null ? '' : h).trim(); });
    const dataRows = trimSheetRows(rows.slice(1), 2000, 60, 300)
      .filter(function (r) { return r && r.some(function (c) { return c !== '' && c != null; }); });
    res.json({ headers: headerCells, rows: dataRows, total: dataRows.length });
  } catch (e) {
    res.status(400).json({ error: '解析失败: ' + e.message });
  }
}));

// ========== 指数历史点增量写入（兼容旧客户端；当前由 Worker 维护） ==========
router.post('/api/index-history', requireLogin, asyncHandler(assertOwnership), rateLimit({ prefix: 'save', windowMs: 60000, max: 30, getKey: (r) => r.session.user || r.ip, message: '保存过于频繁，请稍后再试' }), asyncHandler(async (req, res) => {
  try {
    const { account, points } = req.body;
    if (!account || !Array.isArray(points)) return res.status(400).json({ error: '无效数据' });
    await upsertIndexPoints(req.session.user, account, points);
    res.json({ ok: true });
  } catch (e) {
    res.json({ error: '保存指数历史失败: ' + e.message });
  }
}));

// 暴露 validateImage / pickVisionModel / 结构化直解析 供测试使用（不改变 router 导出）
router.validateImage = validateImage;
router.pickVisionModel = pickVisionModel;
router.fetchAiWithRetry = fetchAiWithRetry;
router.detectExcelMapping = detectExcelMapping;
router.buildStructuredItems = buildStructuredItems;
router.parseNumericCell = parseNumericCell;
router.normalizeDateCell = normalizeDateCell;
router.normalizeImportedItems = normalizeImportedItems;
router.parseModelItems = parseModelItems;
router.VISION_PARSE_PROMPT = VISION_PARSE_PROMPT; // 供验收实测脚本复用同一识别指令
router.callAiFallback = callAiFallback; // 供验收实测脚本走同一多模型调用链

module.exports = router;
