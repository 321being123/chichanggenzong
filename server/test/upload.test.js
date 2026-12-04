// P1-7 回归：上传图片校验（魔数）与 AI 模型白名单
// 目标：伪造 MIME 的非图片被拒；超大图被拒；客户端无法指定名单外的高成本模型。
const assert = require('assert');
const router = require('../routes/import');
const { fetchSafeAi } = require('../services/ai');
const { safeParseExcel } = require('../services/excelSafe');

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + (e && e.message)); process.exitCode = 1; }
}

// 构造一段合法图片 data URI：给定魔数字节 + 伪造扩展名
function imgURI(magic, fakeExt) {
  const b = Buffer.concat([Buffer.from(magic), Buffer.from('payload')]);
  return 'data:image/' + fakeExt + ';base64,' + b.toString('base64');
}

async function main() {
  console.log('上传与内存控制（P1-7）:');

  await check('合法 PNG 魔数通过', () => {
    assert.strictEqual(router.validateImage(imgURI([0x89, 0x50, 0x4e, 0x47], 'png')), null);
  });
  await check('合法 JPEG 魔数通过', () => {
    assert.strictEqual(router.validateImage(imgURI([0xff, 0xd8, 0xff], 'jpeg')), null);
  });
  await check('合法 GIF 魔数通过', () => {
    assert.strictEqual(router.validateImage(imgURI([0x47, 0x49, 0x46], 'gif')), null);
  });
  await check('伪造 MIME 的非图片（PHP 内容）被拒', () => {
    const php = Buffer.from('<?php echo "hack"; ?>');
    const uri = 'data:image/png;base64,' + php.toString('base64');
    assert.strictEqual(router.validateImage(uri), '不支持的图片格式');
  });
  await check('非图片 MIME 被拒', () => {
    const uri = 'data:text/html;base64,' + Buffer.from('<script>x</script>').toString('base64');
    assert.strictEqual(router.validateImage(uri), '仅支持图片文件');
  });
  await check('空图片被拒', () => {
    assert.strictEqual(router.validateImage(''), '缺少图片');
  });
  await check('超过 6MB 被拒（与前端/手机端同一容量边界）', () => {
    const big = 'data:image/png;base64,' + Buffer.alloc(6 * 1024 * 1024 + 100).toString('base64');
    assert.strictEqual(router.validateImage(big), '图片过大（上限 6MB），请重新截图或分批上传', '应按体积拒绝（而非格式错误）');
  });

  await check('白名单内模型放行', () => {
    assert.strictEqual(router.pickVisionModel('agnes-2.5-flash'), 'agnes-2.5-flash');
  });
  await check('已废弃模型回落当前默认', () => {
    assert.strictEqual(router.pickVisionModel('agnes-2.0-flash'), 'agnes-2.5-flash');
  });
  await check('名单外高成本模型回落默认', () => {
    assert.strictEqual(router.pickVisionModel('gpt-4o-omni-ultra-expensive'), 'agnes-2.5-flash');
  });
  await check('空模型回落默认', () => {
    assert.strictEqual(router.pickVisionModel(''), 'agnes-2.5-flash');
  });

  await check('AI 503 自动重试后成功', async () => {
    let calls = 0;
    const response = await router.fetchAiWithRetry('https://example.com', {}, async () => {
      calls++;
      return { status: calls < 3 ? 503 : 200, ok: calls === 3 };
    }, [0, 0], ['example.com']);
    assert.strictEqual(response.status, 200);
    assert.strictEqual(calls, 3);
  });

  await check('AI 非临时错误不重试', async () => {
    let calls = 0;
    const response = await router.fetchAiWithRetry('https://example.com', {}, async () => {
      calls++;
      return { status: 400, ok: false };
    }, [0, 0], ['example.com']);
    assert.strictEqual(response.status, 400);
    assert.strictEqual(calls, 1);
  });

  await check('AI 同源跳转逐跳校验并手动跟随', async () => {
    let calls = 0;
    const response = await fetchSafeAi('https://example.com/v1', {}, ['example.com'], async (url, options) => {
      calls++;
      assert.strictEqual(options.redirect, 'manual');
      if (calls === 1) return { status: 307, headers: { get: name => name === 'location' ? '/v2' : null } };
      return { status: 200, ok: true };
    });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(calls, 2);
  });

  await check('AI 跨域跳转被拒绝且不转发请求', async () => {
    await assert.rejects(
      () => fetchSafeAi('https://example.com/v1', { headers: { Authorization: 'Bearer test' } }, ['example.com'], async () => ({
        status: 302,
        headers: { get: name => name === 'location' ? 'https://other.example/v2' : null }
      })),
      /跨域跳转/
    );
  });

  // ===== Excel 结构化直解析（表头清晰不走大模型）=====
  await check('持仓历史表直解析为 position', () => {
    const items = router.buildStructuredItems([
      ['交易日期', '证券代码', '证券名称', '股票余额', '成本价'],
      ['2026-01-05', '600519', '贵州茅台', '100', '1800.50']
    ]);
    assert.ok(items && items.length === 1);
    assert.strictEqual(items[0].kind, 'position');
    assert.strictEqual(items[0].code, '600519');
    assert.strictEqual(items[0].price, 1800.5);
    assert.strictEqual(items[0].quantity, 100);
  });
  await check('成交明细表（有买卖标志）直解析为 trade 且方向/日期/金额正确', () => {
    const items = router.buildStructuredItems([
      ['成交日期', '证券代码', '证券名称', '买卖标志', '成交价格', '成交数量', '发生金额'],
      ['2026-07-09', '000001', '平安银行', '买入', '12.34', '100', '1234.00'],
      ['2026-07-10', '600519', '贵州茅台', '卖出', '1850.00', '50', '92500.00']
    ]);
    assert.ok(items && items.length === 2);
    assert.strictEqual(items[0].kind, 'trade');
    assert.strictEqual(items[0].direction, 'buy');
    assert.strictEqual(items[0].date, '2026-07-09');
    assert.strictEqual(items[0].amount, 1234);
    assert.strictEqual(items[1].direction, 'sell');
  });
  await check('带括号注释表头也能命中（持仓数量(股)）', () => {
    const items = router.buildStructuredItems([
      ['证券代码', '证券名称', '持仓数量(股)', '买入均价(元)'],
      ['300750', '宁德时代', '200', '210.35']
    ]);
    assert.ok(items && items.length === 1 && items[0].kind === 'position');
  });
  await check('千分位数字正确转换', () => {
    const items = router.buildStructuredItems([
      ['代码', '名称', '价格', '数量'],
      ['601318', '中国平安', '45,600.50', '1,000']
    ]);
    assert.ok(items && items[0].price === 45600.5 && items[0].quantity === 1000);
  });
  await check('港股代码 5 位补零', () => {
    const items = router.buildStructuredItems([
      ['代码', '名称', '价格', '数量'],
      ['700', '腾讯控股', '380.20', '100'],
      ['9988', '阿里巴巴', '95.50', '200']
    ]);
    assert.ok(items && items[0].code === '00700' && items[1].code === '09988');
  });
  await check('港股名称纠正六位误识别代码', () => {
    const items = router.buildStructuredItems([
      ['代码', '名称', '价格', '数量'],
      ['000152', '深圳国际', '5.07', '4500']
    ]);
    assert.ok(items && items.length === 1);
    assert.strictEqual(items[0].code, '00152');
    const hkCls = require('../../public/js/code-classify')(items[0].code, items[0].name);
    assert.strictEqual(hkCls.subtype, '股票');
    assert.strictEqual(hkCls.marketLabel, '港股');
  });
  await check('导入主档纠正江西铜业六位港股代码', async () => {
    const items = await router.normalizeImportedItems([
      { kind: 'trade', code: '000358', name: '江西铜业股份', price: 40.28, quantity: 1000 }
    ], async (_sql, params) => {
      assert.deepStrictEqual(params[0], ['000358', '00358']);
      return { rows: [{ canonical_code: '00358.HK', name: '江西铜业股份', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD' }] };
    });
    assert.strictEqual(items[0].code, '00358');
    assert.strictEqual(items[0].subtype, '股票');
    assert.strictEqual(items[0].market, 'hk');
    assert.strictEqual(items[0].quote_currency, 'HKD');
  });
  await check('主档存在 A 股同码时不误改为港股', async () => {
    const items = await router.normalizeImportedItems([
      { kind: 'trade', code: '000001', name: '平安银行', price: 10, quantity: 100 }
    ], async () => ({ rows: [
      { canonical_code: '00001.HK', name: '长江实业集团', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD' },
      { canonical_code: '000001.SZ', name: '平安银行', market: 'CN', exchange_code: 'SZSE', currency_code: 'CNY' }
    ] }));
    assert.strictEqual(items[0].code, '000001');
    assert.strictEqual(items[0].subtype, undefined);
  });
  await check('A 股主档缺失且名称不匹配时不误改为港股', async () => {
    const items = await router.normalizeImportedItems([
      { kind: 'position', code: '000858', name: '五粮液', price: 100, quantity: 100 }
    ], async () => ({ rows: [
      { canonical_code: '00858.HK', name: '精优药业', market: 'HK', exchange_code: 'HKEX', currency_code: 'HKD' }
    ] }));
    assert.strictEqual(items[0].code, '000858');
    assert.strictEqual(items[0].subtype, undefined);
  });
  await check('复杂对账单（无核心列）返回 null 走大模型', () => {
    const items = router.buildStructuredItems([
      ['序号', '资金账号', '摘要', '发生额', '结余'],
      ['1', 'A12345', '买入手续费', '-5.00', '995.00']
    ]);
    assert.strictEqual(items, null);
  });
  await check('无数据行返回 null', () => {
    assert.strictEqual(router.buildStructuredItems([['代码', '名称']]), null);
  });

  // ===== 数值清洗 / 日期归一化 / 文件格式兼容 =====
  await check('数值清洗：千分位/单位/货币符号', () => {
    assert.strictEqual(router.parseNumericCell('1,234.56'), 1234.56);
    assert.strictEqual(router.parseNumericCell('100股'), 100);
    assert.strictEqual(router.parseNumericCell('12.34元'), 12.34);
    assert.strictEqual(router.parseNumericCell(-5), -5);
    assert.ok(isNaN(router.parseNumericCell('N/A')));
    assert.ok(isNaN(router.parseNumericCell(null)));
  });
  await check('日期归一化：英文/斜杠/中文/ISO', () => {
    assert.strictEqual(router.normalizeDateCell('Tue Aug 21 2018 08:00:00 GMT+0800 (中国标准时间)'), '2018-08-21');
    assert.strictEqual(router.normalizeDateCell('2026/1/5'), '2026-01-05');
    assert.strictEqual(router.normalizeDateCell('2026.1.5'), '2026-01-05');
    assert.strictEqual(router.normalizeDateCell('2026年1月5日'), '2026-01-05');
    assert.strictEqual(router.normalizeDateCell('2026-07-09'), '2026-07-09');
    assert.strictEqual(router.normalizeDateCell(new Date(Date.UTC(2026, 0, 5))), '2026-01-05');
  });
  await check('直解析增强：带单位数值 + 英文日期 + 卖出方向', () => {
    const items = router.buildStructuredItems([
      ['日期', '代码', '名称', '买卖', '价格', '数量', '金额'],
      ['2026/7/9', '000001', '平安银行', '买入', '12.34元', '100股', '1,234.00'],
      ['Tue Aug 21 2018 08:00:00 GMT+0800 (中国标准时间)', '600519', '贵州茅台', '卖出', '1,850.00', '50', '92,500.00']
    ]);
    assert.ok(items && items.length === 2);
    assert.strictEqual(items[0].date, '2026-07-09');
    assert.strictEqual(items[0].price, 12.34);
    assert.strictEqual(items[0].quantity, 100);
    assert.strictEqual(items[0].amount, 1234);
    assert.strictEqual(items[1].date, '2018-08-21');
    assert.strictEqual(items[1].direction, 'sell');
  });
  await check('CSV 支持（UTF-8 BOM 中文表头）', async () => {
    const csv = '\uFEFF证券代码,证券名称,持仓数量,成本价\n600519,贵州茅台,100,1800.5\n000001,平安银行,500,12.34\n';
    const parsed = await safeParseExcel(Buffer.from(csv, 'utf8').toString('base64'), { mode: 'first' });
    assert.deepStrictEqual(parsed.rows[0], ['证券代码', '证券名称', '持仓数量', '成本价']);
    const items = router.buildStructuredItems(parsed.rows);
    assert.ok(items && items.length === 2 && items[0].code === '600519' && items[0].quantity === 100);
  });
  await check('xls 老格式明确拒绝', async () => {
    const xls = Buffer.concat([Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]), Buffer.alloc(100)]);
    try {
      await safeParseExcel(xls.toString('base64'), { mode: 'first' });
      assert.fail('xls 应被拒绝');
    } catch (e) {
      assert.ok(/不支持 .xls/.test(e.message), '应提示另存为 xlsx/csv，实际: ' + e.message);
    }
  });

  console.log('\n通过 ' + passed + ' 项');
}

main()
  .then(() => { if (process.exitCode) { console.error('存在失败用例'); process.exit(1); } process.exit(0); })
  .catch(e => { console.error(e); process.exit(1); });
