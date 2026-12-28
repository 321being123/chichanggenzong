// 本地账本计算；所有调用入口复用此服务，不联网。外部日终资金下一交易日投入。
const crypto = require('crypto');
const { pool } = require('../db/connection');
const { loadCashInputs } = require('./accountCash');
const NavMath = require('../../public/shared/nav-math');
const CoreDate = require('../../public/shared/core-date');
const { loadHolidays } = require('../config/holidays');
const { resolveInstrument } = require('./securityIdentity');
const txControl = require('../repositories/transactionControl');
const repository = require('../repositories/cashIncomeRepository.js');
const VERSION = 'cash-income-v1';
function stable(value) {
  if(value instanceof Date) return value.toJSON();
  if(Array.isArray(value)) return value.map(stable);
  if(value && typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])]));
  return value;
}
const hash = value => crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const round = value => Math.round((value + Number.EPSILON) * 100) / 100;
function calculateBondInterest(action,holding){
  const raw=action.raw_payload;
  const grossPerBond=Number(action.cash_per_share_pre_tax);
  if(holding.reason)return {reason:holding.reason};
  if(!Number.isInteger(holding.quantity)||holding.quantity<0)return {reason:'unverified_quantity_unit'};
  if(raw?.incomeKind!=='bond_interest'||!raw.documentId||raw.quantityUnit!=='bond'||action.currency_code!=='CNY'||!action.record_date||!action.pay_date||action.pay_date<=action.record_date||action.cash_per_share_pre_tax==null||!Number.isFinite(grossPerBond)||grossPerBond<0)return {reason:'incomplete_bond_interest_terms'};
  const gross=round(holding.quantity*grossPerBond),tax=round(gross*0.2);
  return {grossPerBond,gross,taxRate:0.2,tax,net:round(gross-tax)};
}
function userTaxExemption(policy,username,identity,action,key,holding) {
  const proof=policy?.cnDividendExemptions?.find(p=>p.eventKey===key&&p.code===identity?.code);
  return identity?.market==='CN'&&action.currency_code==='CNY'&&action.raw_payload?.documentId&&
    proof?.confirmedBy===username&&proof.holdingPeriod==='over_one_year'&&proof.allEntitledShares===true&&
    Number(proof.quantity)===holding.quantity&&holding.quantity>0&&!holding.reason ? proof : null;
}
function userScopeExclusion(policy,username,code) {
  return policy?.dividendScopeExclusions?.find(p=>p.code===code&&p.confirmedBy===username&&p.reason&&p.outsideStockDividendScope===true)||null;
}
function shiftDay(day, offset = 1) {
  const instant = new Date(day + 'T12:00:00+08:00');
  instant.setUTCDate(instant.getUTCDate() + offset);
  return CoreDate.dateInZone(instant, 'Asia/Shanghai');
}
function calendarFor(years) {
  return day => {
    if (!Array.isArray(years[day.slice(0,4)])) throw new Error('缺少逆回购清算日历年份：' + day.slice(0,4));
    const weekday = new Date(day + 'T12:00:00+08:00').getUTCDay();
    return weekday > 0 && weekday < 6 && !years[day.slice(0,4)].includes(day);
  };
}
function nextTradingDay(day, isTradingDay) {
  let next = shiftDay(day);
  while (!isTradingDay(next)) next = shiftDay(next);
  return next;
}
function hkDividendCalendar(years,rows){
  const cn=calendarFor(years),byDate=new Map(rows.map(r=>[r.trade_date,r]));
  return day=>{
    try{if(!cn(day))return {isOpen:false,source:'local_cn_holiday_calendar'};}catch(_){return null;}
    const row=byDate.get(day);
    if(row){const facts=require('./marketState').normalizeHkCalendarRow(row);return facts.qualityStatus==='passed'?{isOpen:facts.status==='open',source:facts.source,evidence:facts.evidence}:null;}
    const schedule=require('../config/hkexAnnualSchedules').scheduleForDate(day);
    return schedule?{isOpen:schedule.isOpen,source:'local_cn_holidays_and_hkex_official_schedule',evidence:schedule.evidence}:null;
  };
}
function holdingAt(trades, code, day, positions) {
  const events = trades.filter(t=>t.code===code).sort((a,b)=>
    String(a.trade_date || a.date).localeCompare(String(b.trade_date || b.date)) ||
    String(a.executed_at || a.date || '').localeCompare(String(b.executed_at || b.date || '')) || String(a.id).localeCompare(String(b.id)));
  if (!events.length || !['open','buy','adjust'].includes(events[0].direction)) return { reason:'missing_position_history' };
  let qty = 0, eligible = 0;
  for (const t of events) {
    const q = Number(t.quantity);
    if (!Number.isFinite(q) || q < 0) return { reason:'invalid_quantity' };
    qty = t.direction === 'adjust' ? q : qty + (t.direction === 'sell' ? -q : q);
    if (qty < 0) return { reason:'incomplete_position_history' };
    if (String(t.trade_date || t.date).slice(0,10) <= day) eligible = qty;
  }
  const current = positions.filter(p=>p.code===code).reduce((s,p)=>s+Number(p.quantity),0);
  if (Math.abs(qty-current)>0.00001) return { reason:'position_history_does_not_reconcile' };
  return { quantity:eligible, basis:'existing_trade_history_reconciled_to_positions', brokerVerified:false };
}
function calculateRepo(input, anchor, targetDate, isTradingDay, dividends = [], options = {}) {
  const fixed = input.cashFlows.filter(f=>f.origin !== 'system' ||
    (f.status === 'confirmed' && !['calculated_from_implemented_action','authorized_dividend_calculation'].includes(f.quality_status)));
  const generated = dividends.slice();
  const rows = [], pending=[], confirmed = new Map(fixed.filter(f=>f.event_key&&NavMath.isEffectiveFlow(f)).map(f=>[f.event_key+'|'+f.flow_type,f]));
  let processedThrough=targetDate;
  for (let day = shiftDay(anchor.date); day <= targetDate; day = shiftDay(day)) {
    if (!isTradingDay(day)) continue;
    const next = nextTradingDay(day,isTradingDay), end = nextTradingDay(next,isTradingDay);
    const previous = shiftDay(day,-1);
    const cash = NavMath.cashAt({...input,cashFlows:fixed.concat(generated)},previous);
    if (cash.incomplete) throw new Error('现金结算数据不完整，不能计算回购本金');
    const matured = generated.concat(fixed).filter(f=>f.date===day && f.flow_type==='repo_interest'&&NavMath.isEffectiveFlow(f))
      .reduce((sum,f)=>sum+Number(f.amount),0);
    const balance=cash.value+matured;
    const event_key = 'repo:204001.SH:'+day;
    if(options.excludedEvents?.includes(event_key))continue;
    if(balance<0){pending.push({code:'204001.SH',eventKey:event_key,date:day,reason:'negative_available_cash',balance});continue;}
    let principal = Math.max(0,Math.floor(balance/1000)*1000);
    // 手续费也须由可用余额承担，不能把整千余额投入后造成负现金。
    while(principal>0 && principal+round(Math.max(0.10,principal*0.000001))>balance) principal-=1000;
    if (principal < 1000) continue;
    const market=options.sourceAdmission&&options.sourceAdmission.status!=='admitted'?null:options.rates?.[day];
    const cutoff=options.fallbackThrough || '2026-10-10';
    if(!market && day>cutoff) {
      if(confirmed.has(event_key+'|repo_interest'))continue;
      pending.push({code:'204001.SH',eventKey:event_key,date:day,reason:options.sourceAdmission&&options.sourceAdmission.status!=='admitted'?'repo_source_admission_pending':'missing_repo_daily_rate'});
      processedThrough=previous;break; // 未知收益影响后续本金，不能跳过缺失日继续假完整递推。
    }
    const annualRate=market?Number(market.annualRate):0.013;
    if(!Number.isFinite(annualRate)) throw new Error('无效市场回购利率');
    const days = Math.round((new Date(end+'T12:00:00+08:00')-new Date(next+'T12:00:00+08:00'))/86400000);
    const gross = round(principal*annualRate*days/365), fee = round(Math.max(0.10,principal*0.000001));
    const evidence = {tradeDate:day,availableDate:next,interestStart:next,interestEndExclusive:end,
      principal,annualRate,rateSource:market?'market_daily_weighted':'policy_fallback_1.3_percent',rateEvidence:market||null,interestDays:days,gross,fee,
      cashPolicy:'previous_day_closing_cny_equivalent_cash_assumed_available',feePolicy:'one_day_0.000001_min_0.10',
      calendarSource:'local_cn_holiday_calendar',brokerVerified:false};
    rows.push(evidence);
    for (const [flow_type,date,amount] of [['repo_fee',day,-fee],['repo_interest',next,gross]]) {
      if (date>targetDate || confirmed.has(event_key+'|'+flow_type)) continue;
      generated.push({date,amount,flow_type,status:'estimated',origin:'system',event_key,evidence,
        quality_status:market?'market_rate_calculation':'policy_estimate',note:market?'一天期逆回购市场日加权利率计算（含费用）':'一天期逆回购估算（年化1.3%，含费用）'});
    }
  }
  return { flows:generated, trades:rows,pending,processedThrough };
}
async function readInputs(client, username, accountName, targetDate) {
  const account = (await repository.select_accounts([username,accountName], client)).rows[0];
  if (!account) throw Object.assign(new Error('账户不存在'),{status:404});
  const data = await loadCashInputs(username,accountName,client);
  data.trades = (await repository.select_trades([username,accountName], client)).rows;
  // 文本金额保留；PG DATE 通过 ::text 消除宿主时区边界。
  data.cashFlows = (await repository.select_cash_flows([username,accountName], client)).rows;
  const positions = (await repository.select_positions([username,accountName], client)).rows;
  const codes = [...new Set([...positions.map(p=>p.code),...data.trades.map(t=>t.code)])];
  const identities=[];
  for (const code of codes) {
    const canonical=await require('./securityIdentity').resolveCanonicalCode(code,'stock',client.query.bind(client));
    const identity=await resolveInstrument({canonicalCode:canonical,instrumentId:positions.find(p=>p.code===code)?.instrument_id},client.query.bind(client));
    if(identity) identities.push({code,...identity});
  }
  const actions = (await repository.select_fundamental_corporate_actions([identities.map(i=>i.instrument_id),targetDate], client)).rows;
  const rates=await require('./repoDailyRates').loadRepoRates(client.query.bind(client));
  const userExcluded=(await repository.select_account_cash_income_pending([account.id], client)).rows.map(r=>r.event_key);
  const coverages=(await repository.select_ops_sync_cursors([identities.map(i=>'cash_dividend:'+i.instrument_id)], client)).rows;
  const sourceAdmission=await require('./repoSourceAdmission').load(client.query.bind(client));
  const dividendFx=(await repository.select_market_fx_rates([targetDate], client)).rows;
  const hkCalendar=(await repository.select_market_trade_calendar(client)).rows;
  return {account,data,positions,identities,actions,rates,userExcluded,coverages,sourceAdmission,dividendFx,hkCalendar,unresolvedCodes:codes.filter(code=>!identities.some(i=>i.code===code))};
}
async function settleCashIncome(username,accountName,{targetDate=CoreDate.todayInZone('Asia/Shanghai'),enable=false,expectedVersion=null}={}) {
  if(!CoreDate.normalizeBusinessDate(targetDate) || targetDate>CoreDate.todayInZone('Asia/Shanghai')) throw Object.assign(new Error('无效收益目标日'),{status:400});
  const client=await pool.connect();
  try {
    await txControl.begin(client, { isolation: 'REPEATABLE READ', readOnly: true });
    const input=await readInputs(client,username,accountName,targetDate);
    const inputVersion=(await repository.select_account_data([username,accountName], client)).rows[0]?.version || 0;
    await txControl.commit(client);
    if(!enable && !input.account.cash_income_policy?.enabled) return {status:'not_enabled'};
    if(expectedVersion!=null && Number(expectedVersion)!==inputVersion) throw Object.assign(new Error('账户已修改，请刷新重算'),{status:409});
    const anchor=NavMath.selectCashAnchor(input.data.navHistory,targetDate);
    if(!anchor) return {status:'missing_cash_anchor'};
    const pending=[],dividends=[],excluded=[],resolutions=[],seen=new Set(),dividendTaxAssessments=[],taxSeen=new Set(),upcomingDividends=[];
    const calendar=loadHolidays(),hkCalendar=hkDividendCalendar(calendar.years,input.hkCalendar);
    // 同一资格/派息事件择一：只表达"按来源权威等级排序"，等级怎么定义在数据层，
    // 这里不出现具体供应商名。等级相同再看公告日与写入顺序，避免供应商行先占事件键。
    const { rankDividendSource } = require('../dataAccess/sourceAuthority');
    const sourceRank = rankDividendSource;
    const orderedActions=input.actions.slice().sort((a,b)=>sourceRank(a)-sourceRank(b)||String(b.announced_at||'').localeCompare(String(a.announced_at||''))||Number(b.action_id)-Number(a.action_id));
    for(const action of orderedActions) {
      const identity=input.identities.find(i=>String(i.instrument_id)===String(action.instrument_id));
      const key='dividend:'+action.instrument_id+':'+action.record_date+':'+action.pay_date;
      const bondInterest=identity?.asset_class==='convertible_bond';
      if(!bondInterest&&userScopeExclusion(input.account.cash_income_policy,username,identity?.code))continue;
      if(!bondInterest&&identity?.market==='CN'&&action.status==='实施'&&action.record_date&&!taxSeen.has(key)){
        taxSeen.add(key);
        const currentHolding=holdingAt(input.data.trades,identity.code,targetDate,input.positions);
        const assessment=require('./cashDividendSettlement').assessDeferredTax({trades:input.data.trades,code:identity.code,recordDate:action.record_date,payDate:action.pay_date,targetDate,grossPerShare:action.cash_per_share_pre_tax,eventKey:key,expectedQuantity:currentHolding.quantity,positionHistoryReason:currentHolding.reason});
        if(assessment.remainingEntitlement.length||assessment.sales.some(s=>s.notBefore>anchor.date))dividendTaxAssessments.push(assessment);
        for(const sale of assessment.sales.filter(s=>s.notBefore>anchor.date)){
          const actual=input.data.cashFlows.find(f=>f.event_key===sale.eventKey&&f.flow_type==='dividend_tax'&&f.status==='confirmed');
          if(actual){resolutions.push({code:identity.code,eventKey:sale.eventKey,flowId:actual.id,revision:actual.revision,reason:'broker_deferred_tax_deduction'});sale.actualAmount=actual.amount;sale.status='broker_confirmed';}
          else if(sale.amount==='0.00'){resolutions.push({code:identity.code,eventKey:sale.eventKey,reason:'verified_fifo_tax_exemption',assessment:sale});sale.status='tax_exempt';}
          else if(sale.amount!==null&&!input.userExcluded.includes(sale.eventKey)){
            sale.status='calculated_applied_estimate';
            dividends.push({date:sale.notBefore,amount:-Number(sale.amount),flow_type:'dividend_tax',origin:'system',status:'estimated',event_key:sale.eventKey,instrument_id:action.instrument_id,quality_status:'authorized_deferred_tax_calculation',note:'公告与FIFO卖出补税计算（估算扣款日）',evidence:{authorizedPolicy:VERSION,brokerVerified:false,dateBasis:'max_announced_pay_date_and_sale_date_estimate',assessment:sale,rule:assessment.rule,fifoRule:assessment.fifoRule}});
            resolutions.push({code:identity.code,eventKey:sale.eventKey,reason:'authorized_deferred_tax_estimate',assessment:sale,brokerVerified:false});
          }
          else pending.push({code:identity.code,eventKey:sale.eventKey,reason:sale.amount===null?'missing_acquisition_date':'deferred_tax_actual_deduction_pending',parentEventKey:key,expectedTax:sale.amount,saleDate:sale.saleDate,notBefore:sale.notBefore,sourceEvidence:assessment});
        }
      }
      if(seen.has(key)) continue;
      if(identity?.market!=='HK'&&action.pay_date<=anchor.date) {excluded.push({code:identity.code,actionId:action.action_id,reason:'before_anchor_not_backfilled'});continue;}
      if(action.status!=='实施') continue;
      seen.add(key);
      if(input.userExcluded.includes(key)) {excluded.push({code:identity.code,actionId:action.action_id,reason:'excluded_by_user'});continue;}
      const actual=input.data.cashFlows.find(f=>f.event_key===key&&f.flow_type==='dividend'&&f.status==='confirmed');
      if(actual) {excluded.push({code:identity.code,actionId:action.action_id,reason:'broker_actual_replaces_calculation'});resolutions.push({code:identity.code,eventKey:key,flowId:actual.id,revision:actual.revision,reason:'broker_actual_evidence'});continue;}
      const holding=holdingAt(input.data.trades,identity.code,action.record_date,input.positions);
      if(bondInterest){
        const estimate=calculateBondInterest(action,holding);
        if(estimate.reason){pending.push({code:identity.code,eventKey:key,reason:estimate.reason});continue;}
        resolutions.push({code:identity.code,eventKey:key,reason:holding.quantity?'validated_bond_interest_inputs':'reconciled_zero_entitlement',holding});
        if(holding.quantity)dividends.push({date:action.pay_date,amount:estimate.net,flow_type:'dividend',origin:'system',status:'estimated',event_key:key,instrument_id:action.instrument_id,quality_status:'authorized_dividend_calculation',note:'可转债利息（已扣20%税，待券商核对）',evidence:{...estimate,incomeKind:'bond_interest',authorizedPolicy:VERSION,recordDate:action.record_date,payDate:action.pay_date,quantity:holding.quantity,quantityUnit:'bond',sourceKey:action.source_key,documentId:action.raw_payload.documentId,brokerVerified:false}});
        continue;
      }
      if(identity.market==='HK'){
        if(input.account.cash_income_policy?.stockConnectChannel!=='stock_connect'){pending.push({code:identity.code,eventKey:key,reason:'missing_stock_connect_channel'});continue;}
        if(holding.reason){pending.push({code:identity.code,eventKey:key,reason:holding.reason});continue;}
        if(!holding.quantity){resolutions.push({code:identity.code,eventKey:key,reason:'reconciled_zero_entitlement',holding});continue;}
        const timing=require('./cashDividendSettlement').hkReceiptDate(action.pay_date,hkCalendar);
        if(timing.reason){pending.push({code:identity.code,eventKey:key,...timing});continue;}
        if(timing.receiptDate<=anchor.date){excluded.push({code:identity.code,actionId:action.action_id,reason:'before_anchor_not_backfilled',...timing});continue;}
        if(timing.receiptDate>targetDate){upcomingDividends.push({code:identity.code,eventKey:key,payDate:action.pay_date,...timing});resolutions.push({code:identity.code,eventKey:key,reason:'scheduled_hk_t_plus_3_not_due',...timing});continue;}
        const group=orderedActions.filter(a=>String(a.instrument_id)===String(action.instrument_id)&&a.record_date===action.record_date&&a.pay_date===action.pay_date&&a.status==='实施');
        const estimate=require('./cashDividendSettlement').estimateHkAnnouncement({actions:group,quantity:holding.quantity,fxRows:input.dividendFx,receiptDate:timing.receiptDate});
        if(estimate.reason){pending.push({code:identity.code,eventKey:key,reason:estimate.reason,...timing,sourceEvidence:action.raw_payload});continue;}
        dividends.push({date:timing.receiptDate,amount:estimate.amount,flow_type:'dividend',origin:'system',status:'estimated',event_key:key,instrument_id:action.instrument_id,quality_status:'authorized_dividend_calculation',note:'港股通公告净额计算（T+3到账与历史汇率估算）',evidence:{authorizedPolicy:VERSION,quantity:holding.quantity,recordDate:action.record_date,payDate:action.pay_date,...timing,...estimate}});
        resolutions.push({code:identity.code,eventKey:key,reason:'authorized_hk_announcement_estimate',estimate,holding,brokerVerified:false});continue;
      }
      const deferredInitial=identity.market==='CN'&&action.raw_payload?.taxTreatment?.kind==='CN_personal_deferred_2015'&&action.raw_payload?.documentId&&action.raw_payload?.taxTreatment?.sourceExcerpt;
      const userExemption=userTaxExemption(input.account.cash_income_policy,username,identity,action,key,holding);
      const netValue=userExemption?action.cash_per_share_pre_tax:action.cash_per_share_after_tax??(deferredInitial?action.cash_per_share_pre_tax:null),net=Number(netValue);
      let reason=holding.reason;
      if(!action.record_date) reason='missing_record_date';
      if(action.currency_code!=='CNY' || identity.market==='HK') reason='missing_stock_connect_net_cny_settlement';
      if(netValue==null || !Number.isFinite(net) || net<0) reason='missing_net_amount';
      if(reason) {pending.push({code:identity.code,actionId:action.action_id,eventKey:key,reason,
        recordDate:action.record_date,payDate:action.pay_date,quantity:holding.quantity||null,
        originalCurrency:action.currency_code,grossOriginal:holding.quantity&&action.cash_per_share_pre_tax!=null?round(holding.quantity*Number(action.cash_per_share_pre_tax)):null,
        sourceKey:action.source_key,sourceEvidence:action.raw_payload});continue;}
      if(!holding.quantity) {excluded.push({code:identity.code,actionId:action.action_id,reason:'no_entitlement_at_record_date'});resolutions.push({code:identity.code,eventKey:key,actionId:action.action_id,reason:'reconciled_zero_entitlement',holding});continue;}
      resolutions.push({code:identity.code,eventKey:key,actionId:action.action_id,reason:'validated_calculation_inputs',holding,netPerShare:net});
      dividends.push({date:action.pay_date,amount:round(net*holding.quantity),flow_type:'dividend',origin:'system',status:'estimated',
        event_key:key,instrument_id:action.instrument_id,quality_status:'authorized_dividend_calculation',note:'已实施分红计算（待券商核对）',
        evidence:{actionId:action.action_id,recordDate:action.record_date,payDate:action.pay_date,quantity:holding.quantity,
          netPerShare:net,userTaxExemption:userExemption,taxTreatment:deferredInitial?action.raw_payload.taxTreatment:null,sourceKey:action.source_key,sourceId:action.source_id,...holding,brokerVerified:false,authorizedPolicy:VERSION}});
    }
    for(const identity of input.identities) {
      const bondInterest=identity.asset_class==='convertible_bond';
      if(!bondInterest&&userScopeExclusion(input.account.cash_income_policy,username,identity.code))continue;
      const sample=input.positions.find(p=>p.code===identity.code) || input.data.trades.find(t=>t.code===identity.code) || {};
      if(!bondInterest&&(identity.asset_class && identity.asset_class!=='stock' || sample.type==='债权' || sample.type==='现金' || /基金|ETF|LOF|可转债|现金/i.test(sample.subtype || ''))) continue;
      const reason=bondInterest?'bond_interest_window_not_verified':identity.market==='HK'?'missing_hk_dividend_facts':'dividend_window_not_verified';
      const coverage=input.coverages.find(r=>r.scope_key==='cash_dividend:'+identity.instrument_id);
      const covered=coverage?.last_success_date>=targetDate&&coverage.cursor_payload?.complete===true&&coverage.cursor_payload?.fromDate<=anchor.date&&coverage.cursor_payload?.parserVersion===require('./cashDividendFacts').PARSER;
      if(covered)resolutions.push({code:identity.code,reason,scope:'cash_dividend:'+identity.instrument_id,coverage:coverage.cursor_payload});
      if(!input.actions.some(a=>String(a.instrument_id)===String(identity.instrument_id)&&a.pay_date>anchor.date && a.status==='实施')) {
        if(!covered)pending.push({code:identity.code,reason});
      }
    }
    for(const code of input.unresolvedCodes) {
      const proof=userScopeExclusion(input.account.cash_income_policy,username,code);
      if(proof){excluded.push({code,reason:'user_confirmed_outside_stock_dividend_scope',proof});resolutions.push({code,reason:'missing_or_ambiguous_identity',excludedByUser:true,proof});}
      else pending.push({code,reason:'missing_or_ambiguous_identity'});
    }
    // 新公告缺少净额不能撤销上一份有效估算；保持原证据并留待核验，补齐后同事件替换。
    for(const gap of pending.filter(p=>['missing_net_amount','missing_event_tax_terms','missing_historical_dividend_fx','incomplete_dividend_settlement_terms','incomplete_bond_interest_terms'].includes(p.reason)&&p.eventKey)) {
      const previous=input.data.cashFlows.find(f=>f.event_key===gap.eventKey&&f.flow_type==='dividend'&&f.origin==='system'&&f.status==='estimated'&&NavMath.isEffectiveFlow(f));
      if(previous&&(!gap.receiptDate||previous.date===gap.receiptDate)&&!dividends.some(f=>f.event_key===previous.event_key))dividends.push({...previous,amount:Number(previous.amount)});
    }
    const computed=calculateRepo(input.data,anchor,targetDate,calendarFor(calendar.years),dividends,{rates:input.rates,sourceAdmission:input.sourceAdmission?.payload||{status:'pending_evidence'},fallbackThrough:'2026-10-10',excludedEvents:input.userExcluded});
    pending.push(...computed.pending);
    for(const trade of computed.trades.filter(r=>r.rateSource==='market_daily_weighted')) resolutions.push({code:'204001.SH',eventKey:'repo:204001.SH:'+trade.tradeDate,reason:'market_daily_rate_available',rateEvidence:trade.rateEvidence});
    await txControl.begin(client);
    const lockedAccount=await repository.select_accounts_1([input.account.id], client);
    if(!lockedAccount.rowCount) throw Object.assign(new Error('账户已删除'),{status:409});
    const lockedVersion=(await repository.select_account_data_1([username,accountName], client)).rows[0]?.version || 0;
    if(lockedVersion!==inputVersion) throw Object.assign(new Error('账户版本已变化，请重试'),{status:409});
    const fresh=await readInputs(client,username,accountName,targetDate);
    if(hash(input)!==hash(fresh)) throw Object.assign(new Error('收益输入已变化，请重试'),{status:409});
    const existing=fresh.data.cashFlows.filter(f=>f.origin==='system');
    const wanted=new Set(computed.flows.map(f=>f.event_key+'|'+f.flow_type));
    let changed=0,earliest=null;
    async function writeRevision(old,row,reason) {
      const revision=(old?.revision || 0)+1;
      await repository.insert_cash_flow_revisions([input.account.id,row.id,row.event_key,revision,old||null,row,reason,username], client);
      changed++; const affected=old?.date&&old.date<row.date?old.date:row.date;if(!earliest || affected<earliest) earliest=affected;
      return revision;
    }
    for(const flow of computed.flows) {
      const old=existing.find(f=>f.event_key===flow.event_key && f.flow_type===flow.flow_type);
      // 实收替换估算后保留实收；分红规则重建仍允许纠正原计算记录。
      if(old?.status==='confirmed' && old.quality_status!=='calculated_from_implemented_action') continue;
      if(old && old.status===flow.status && Number(old.amount)===flow.amount && old.date===flow.date && old.anchor_date===anchor.date && hash(old.evidence)===hash(flow.evidence)) continue;
      const id=old?.id || 'income_'+hash([input.account.id,flow.event_key,flow.flow_type]).slice(0,28);
      const revision=await writeRevision(old,{...flow,id},old?'recalculation':'initial_calculation');
      await repository.insert_cash_flows([id,username,accountName,input.account.id,flow.date,flow.amount,flow.flow_type,flow.status,flow.event_key,anchor.date,flow.instrument_id||null,
          flow.quality_status,VERSION,flow.evidence,flow.note,revision], client);
    }
    for(const old of existing.filter(f=>f.date>anchor.date && f.date<=computed.processedThrough && f.status!=='revoked' &&
      f.calculation_version===VERSION && !wanted.has(f.event_key+'|'+f.flow_type) && (f.status==='estimated'||f.quality_status==='calculated_from_implemented_action'))) {
      const revision=await writeRevision(old,{...old,status:'revoked'},'no_longer_eligible');
      await repository.update_cash_flows([old.id,revision,username,accountName], client);
    }
    const last=computed.trades.at(-1);
    const state={version:VERSION,targetDate,anchorDate:anchor.date,anchorCash:Number(anchor.cashCny),changed,pending,excluded,dividendTaxAssessments,upcomingDividends,repoSourceAdmission:input.sourceAdmission?{...input.sourceAdmission.payload,rawRecordId:input.sourceAdmission.raw_record_id}:{status:'pending_evidence',gaps:['source_admission_not_recorded']},
      dividendCalculated:round(dividends.filter(f=>f.flow_type==='dividend').reduce((s,f)=>s+f.amount,0)),deferredTaxCalculated:round(dividends.filter(f=>f.flow_type==='dividend_tax').reduce((s,f)=>s+f.amount,0)),
      repoNetCalculated:round(computed.flows.filter(f=>/^repo_/.test(f.flow_type)).reduce((s,f)=>s+f.amount,0)),
      repoTrades:computed.trades.length,repoPolicy:'GC001_daily_weighted_fallback_through_2026_10_10',repoFallbackThrough:'2026-10-10',repoOccupiedPrincipal:last?.availableDate>targetDate?last.principal:0,
      status:pending.length?'partial':'calculated',brokerReconciled:false};
    state.repoMarketRateDays=computed.trades.filter(t=>t.rateSource==='market_daily_weighted').length;
    state.repoFallbackDays=computed.trades.length-state.repoMarketRateDays;
    state.progress={targetFrom:anchor.date,targetThrough:targetDate,processedThrough:computed.processedThrough,remainingStages:pending.length?['source_or_settlement_evidence']:[],nextAttemptAt:pending.length?new Date(Date.now()+86400000).toISOString():null};
    state.pendingLifecycle=await require('./cashIncomePending').syncPending(client,input.account.id,pending,inputVersion,username,resolutions);
    state.pendingCounts=Object.fromEntries(['pending','resolved','excluded_by_user','source_blocked'].map(s=>[s,state.pendingLifecycle.filter(r=>r.state===s).length]));
    await repository.update_accounts([input.account.id,{...input.account.cash_income_policy,enabled:true,version:VERSION,authorizedBy:username,scope:'after_latest_imported_cash',calculationBasis:'announcements_and_existing_trades',brokerStatementsRequired:false,enabledAt:input.account.cash_income_policy?.enabledAt||new Date().toISOString()},state], client);
    if(changed) await require('./tradeLedger').markNavDirty(client,username,accountName,earliest,'cashflow');
    // 在原历史资产口径上增量接入收益；不伪造缺失历史价格，保留基准与原始资产值。
    // 每行保存已应用金额，重跑、更正和实际替换均从原值计算，不能再次叠加。
    const ledger=(await repository.select_cash_flows_1([input.account.id], client)).rows;
    const navs=(await repository.select_nav_history([username,accountName,anchor.date], client)).rows;
    // 流水已在本事务更新，直接复用账户同源投影；不再独立按旧资产续算NAV。
    const performance=await require('../db/accounts').loadAccountDataInSession(username,accountName,client);
    const canonicalByDate=new Map(performance.performanceHistory.map(n=>[n.date,n]));
    const navBasisPendingDates=[];
    let previous=null,navUpdated=0;
    for(const nav of navs) {
      if(nav.date>targetDate) break;
      if(nav.is_locked || nav.snapshot_source==='imported' || nav.diagnostics?.manualNavOverride) {previous=nav;continue;}
      const amount=round(ledger.filter(f=>f.origin==='system' && f.date>anchor.date && f.date<=nav.date && NavMath.isEffectiveFlow(f))
        .reduce((sum,f)=>sum+Number(f.amount),0));
      const base=nav.diagnostics?.cashIncomeBaseAsset ?? Number(nav.total_asset);
      if(!Number.isFinite(base) || !previous) continue;
      const canonical=canonicalByDate.get(nav.date);
      const qualified=canonical?.basis && canonical.nav>0 && canonical.totalAsset!=null;
      const total=round(qualified?canonical.totalAsset:base+amount);
      const value=qualified?Math.round(canonical.nav*1000000)/1000000:Number(nav.nav);
      if(!qualified) navBasisPendingDates.push(nav.date);
      if(!Number.isFinite(value) || value<=0) continue;
      // F-11：现金收益重算会改写净值与总资产，旧的操作标识必须失效，避免断网回执误认成本次保存。
      const keptDiagnostics={...(nav.diagnostics||{})};
      delete keptDiagnostics.receiptToken;
      const isTodayNav = nav.date === CoreDate.todayInZone('Asia/Shanghai');
      const { resolveSnapshotFxRate } = require('./navAttribution');
      const basisHkRateRaw = isTodayNav
        ? Number(performance.hkRate)
        : Number(resolveSnapshotFxRate(nav));
      const hkRateToSync = qualified && Number.isFinite(basisHkRateRaw) && basisHkRateRaw > 0
        ? Math.round(basisHkRateRaw * 1000000) / 1000000
        : null;
      const diagnostics={...keptDiagnostics,cashIncomeBaseAsset:qualified?round(total-amount):base,cashIncomeApplied:amount,cashIncomeVersion:VERSION,
        cashIncomeIncludesEstimates:true,historicalValuation:qualified?'homepage_asset_basis':'preserved_existing_asset_basis',
        navBasisStatus:qualified?'complete':'missing_nav_basis',...(qualified?{homepageBasis:{...nav.diagnostics?.homepageBasis,...canonical.basis,
          ...(isTodayNav?{
            positions:performance.positions.map(p=>({code:p.code,quantity:p.quantity,price:p.price,subtype:p.subtype})),
            cash:performance.cash,hkRate:performance.hkRate}: {})}}:{}),brokerReconciled:false};
      const hkRateChanged = hkRateToSync != null && Math.abs(Number(nav.hk_rate || 0) - hkRateToSync) > 0.0000005;
      if(Number(nav.total_asset)!==total || Math.abs(Number(nav.nav)-value)>0.00000001 || hash(nav.diagnostics)!==hash(diagnostics) || hkRateChanged) {
        await repository.update_nav_history([username,accountName,nav.date,total,value,diagnostics,
          Boolean(qualified&&isTodayNav),new Date().toISOString(),hkRateToSync], client);
        navUpdated++;
      }
      previous={...nav,total_asset:total,nav:value};
    }
    state.navUpdated=navUpdated;
    state.historicalNavBasis='homepage_projection_when_qualified';
    state.navBasisPendingDates=navBasisPendingDates;
    // 旧脏日期不清除：本阶段只应用现金收益，历史行情/持仓待办仍由既有重放处理。
    await repository.update_accounts_1([input.account.id,state], client);
    if(navUpdated) await repository.update_account_data([username,accountName], client);
    await txControl.commit(client);
    return state;
  } catch(e) {await txControl.rollback(client);throw e;} finally {client.release();}
}
module.exports={settleCashIncome,calculateBondInterest,calculateRepo,holdingAt,calendarFor,hkDividendCalendar,shiftDay,VERSION,userTaxExemption,userScopeExclusion};
