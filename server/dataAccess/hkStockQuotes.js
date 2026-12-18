'use strict';

// 接收已由统一主档确定身份的港股个股/三个港股指数及 A 股个股/常见境内指数；
// 供应商前缀不进入主档或缓存键，普通读取仅按缺口补取，未准入品种不改来源。
const { withExternalCallGuard } = require('../services/externalCallGuard');
const { saveCache } = require('../repositories/tencentQuoteCacheRepository');
const { todayInZone } = require('../../public/shared/core-date');
const { parseQuoteTime } = require('../services/tencentQuote');
const pending = new Map();

function number(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function xueqiuRequestSymbol(symbol) {
  const code = String(symbol || '').slice(2);
  return /^\d{5}$/.test(code) ? code : String(symbol || '').toUpperCase();
}

function xueqiuCanonicalSymbol(raw) {
  const text = String(raw || '').trim();
  if (/^\d{5}$/.test(text)) return 'hk' + text;
  if (/^HK\d{5}$/i.test(text)) return 'hk' + text.slice(2);
  if (/^HK[A-Z]+$/i.test(text)) return 'hk' + text.slice(2).toUpperCase();
  if (/^(SH|SZ|BJ)\d{6}$/i.test(text)) return text.slice(0, 2).toLowerCase() + text.slice(2);
  return null;
}

function sinaRequestSymbol(symbol) {
  return /^hk/.test(symbol) ? 'rt_' + symbol : symbol;
}

const providers = [
  {
    source: 'xueqiu',
    url: symbols => 'https://stock.xueqiu.com/v5/stock/realtime/quotec.json?symbol=' +
      symbols.map(xueqiuRequestSymbol).join(','),
    referer: 'https://xueqiu.com/', encoding: 'utf8',
    parse(text, add) {
      for (const row of JSON.parse(text).data || []) {
        const symbol = xueqiuCanonicalSymbol(row.symbol);
        const time = number(row.timestamp);
        if (symbol && time >= 1e12 && time <= Date.now()) {
          add(symbol, row.name, row.current, row.percent, new Date(time).toISOString());
        }
      }
    },
  },
  {
    source: 'sina',
    url: symbols => 'https://hq.sinajs.cn/list=' + symbols.map(sinaRequestSymbol).join(','),
    referer: 'https://finance.sina.com.cn/', encoding: 'gbk',
    parse(text, add) {
      for (const [, symbol, data] of text.matchAll(/var hq_str_rt_(hk[0-9A-Za-z]+)="([^"]*)"/g)) {
        const p = data.split(',');
        add(symbol, p[1], p[6], p[8], parseQuoteTime(p[17] + ' ' + p[18]));
      }
      for (const [, symbol, data] of text.matchAll(/var hq_str_((?:sh|sz|bj)[0-9]{6})="([^"]*)"/g)) {
        const p = data.split(',');
        const price = number(p[3]);
        const prevClose = number(p[2]);
        const pct = price != null && prevClose != null && prevClose > 0
          ? Number((((price - prevClose) / prevClose) * 100).toFixed(2))
          : null;
        add(symbol, p[0], price, pct, parseQuoteTime(p[30] + ' ' + p[31]));
      }
    },
  },
];

async function supplement(provider, symbols, day) {
  const { source, url, referer, encoding, parse } = provider;
  const key = source + ':' + day + ':' + [...symbols].sort().join(',');
  if (!pending.has(key)) {
    const task = withExternalCallGuard(source, 'quote:' + symbols.join(','), day, async () => {
      const response = await fetch(url(symbols), {
        headers: { Referer: referer, 'User-Agent': 'Mozilla/5.0' },
        redirect: 'error', signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const error = new Error(source + ' HTTP ' + response.status);
        error.source = source;
        error.code = response.status === 429 ? 'RATE_LIMIT' : 'HTTP_' + response.status;
        error.errorType = response.status === 429 ? 'rate_limit' : 'network';
        throw error;
      }
      const text = new TextDecoder(encoding).decode(await response.arrayBuffer());
      const rows = new Map();
      parse(text, (symbol, name, value, pct, quote_time) => {
        const price = number(value);
        const time = Date.parse(quote_time);
        if (!symbols.includes(symbol) || !(price > 0) || !(time <= Date.now())) return;
        if (rows.has(symbol) && Date.parse(rows.get(symbol).quote_time) >= time) return;
        rows.set(symbol, { source, symbol, code: symbol.slice(2),
          market: /^hk/.test(symbol) ? 'hk' : symbol.slice(0, 2),
          name: name || '', price, change: number(pct), quote_time });
      });
      return rows;
    }).then(async rows => {
      await saveCache(rows);
      return rows;
    }).finally(() => pending.delete(key));
    pending.set(key, task);
  }
  return pending.get(key);
}

async function fill({ symbols, received, fresh, merge, force }) {
  const now = Date.now();
  const businessDate = todayInZone('Asia/Shanghai', new Date(now));
  // 只在主动强刷时对旧时间戳追加核对。没有新成交也可能出现时间差，仍保留最新有效价。
  const stale = quote => force && now - new Date(quote.quote_time).getTime() >= 15 * 60000;
  let missing = symbols.filter(s => !received.has(s) || stale(received.get(s)));
  for (const provider of providers) {
    if (!missing.length) break;
    try {
      const rows = await supplement(provider, missing, businessDate);
      merge(rows);
      missing = missing.filter(s => !rows.has(s) || stale(fresh.get(s)));
    } catch (error) {
      if (['CANCELLED', 'DEADLINE_EXCEEDED', 'JOB_BUDGET_EXCEEDED'].includes(error?.code)) throw error;
      // 单个来源异常只影响尚未补齐的代码，保留本批其他报价与原缓存。
    }
  }
}

module.exports = { sources: ['tencent', ...providers.map(p => p.source)], fill };
