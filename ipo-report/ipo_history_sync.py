#!/usr/bin/env python3
"""独立的新股历史增量同步任务。

数据源：Tushare new_share（官方口径：申购日、上市日及发行字段）。
首次无游标时回看两年；后续从成功游标向前重叠 60 天。
任何空结果、异常响应或字段结构错误都会使任务失败，且不覆盖旧数据。
"""
import argparse
import hashlib
import json
import re
import os
import random
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict
from datetime import date, datetime, time as dt_time, timedelta
from zoneinfo import ZoneInfo

import psycopg2
from psycopg2.extras import Json, RealDictCursor

from _common import _load_env, _tushare
from external_call_guard import ExternalCallGuardError, guarded_urlopen, get_external_call_stats
from instrument_identity import ensure_instrument, resolve_canonical_code, resolve_provider_code

_load_env()

_SHANGHAI = ZoneInfo("Asia/Shanghai")


def _now_shanghai(value=None):
    if value is None:
        return datetime.now(_SHANGHAI)
    if value.tzinfo is None:
        return value.replace(tzinfo=_SHANGHAI)
    return value.astimezone(_SHANGHAI)


def _today_shanghai(value=None):
    return _now_shanghai(value).date()

SCOPE_KEY = "global:ipo_history"
DATASET_CODE = "new_share"
REQUIRED_FIELDS = (
    "ipo_date", "listing_date", "issue_price", "total_shares",
    "online_shares", "online_lottery_rate", "subscribe_upper_limit",
    "fund_raised", "circulation_mv",
)
QUALITY_BASE_FIELDS = (
    "ipo_date", "issue_price", "total_shares", "online_shares",
    "online_lottery_rate", "subscribe_upper_limit", "fund_raised", "circulation_mv",
)
# 中签率在发行结果公告后才具备；基础事实分区不能因尚未到披露时点而阻断。
QUALITY_PUBLICATION_FIELDS = tuple(field for field in QUALITY_BASE_FIELDS if field != "online_lottery_rate")
QUALITY_DETAIL_FIELDS = ("industry", "industry_pe", "main_business")
INDUSTRY_MISSING_SQL = """(
    industry IS NULL OR btrim(industry) !~ '^[一-鿿、Ⅱ]{1,40}$'
    OR industry ~ '代码|属于|指引|下属|标准|中的|分类|公司|上属于'
)"""


def _valid_industry(value):
    from ipo_lib_fetch import valid_ipo_industry_name
    return valid_ipo_industry_name(value)


COMPLETE_UNMAPPED_CHAIN_SQL = """(
    business_exposure#>>'{industry_chain,status}'='complete'
    AND COALESCE(business_exposure#>>'{industry_chain,evidence,url}','')<>''
    AND COALESCE(business_exposure#>>'{industry_chain,evidence,content_hash}','')<>''
    AND CASE WHEN jsonb_typeof(business_exposure#>'{industry_chain,products}')='array'
             THEN jsonb_array_length(business_exposure#>'{industry_chain,products}')>0 ELSE FALSE END
    AND CASE WHEN jsonb_typeof(business_exposure#>'{industry_chain,upstream}')='array'
             THEN jsonb_array_length(business_exposure#>'{industry_chain,upstream}')>0 ELSE FALSE END
    AND CASE WHEN jsonb_typeof(business_exposure#>'{industry_chain,downstream}')='array'
             THEN jsonb_array_length(business_exposure#>'{industry_chain,downstream}')>0 ELSE FALSE END
)"""
BUSINESS_EXPOSURE_MISSING_SQL = """((
    business_exposure IS NULL OR business_exposure='{}'::jsonb
    OR NOT (business_exposure ? 'exposures')
    OR CASE WHEN jsonb_typeof(business_exposure->'exposures')='array'
            THEN jsonb_array_length(business_exposure->'exposures')=0
            ELSE TRUE END
    OR (business_exposure->>'version'='2'
        AND COALESCE(business_exposure#>>'{industry_chain,status}','') <> 'complete')
) AND NOT COALESCE(""" + COMPLETE_UNMAPPED_CHAIN_SQL + ",FALSE))"
KNOWN_INDUSTRY_FALLBACK_SQL = """(
    COALESCE(source_payload->'historical_enrichment'->>'industry_source',
             source_payload->'historical_enrichment'->'industry_diagnostic'->>'source')
      = 'tushare_stock_basic'
)"""


def _has_business_exposures(value):
    chain = value.get('industry_chain') if isinstance(value, dict) else None
    if isinstance(chain, dict) and chain.get('status') == 'complete':
        evidence = chain.get('evidence') or {}
        if (evidence.get('url') and evidence.get('content_hash')
                and all(isinstance(chain.get(key), list) and chain[key]
                        for key in ('products', 'upstream', 'downstream'))):
            return True
    if not isinstance(value, dict) or not isinstance(value.get("exposures"), list) or not value["exposures"]:
        return False
    if str(value.get("version") or "") == "2":
        chain = value.get("industry_chain") if isinstance(value.get("industry_chain"), dict) else {}
        return chain.get("status") == "complete"
    return True


def _is_official_ipo_source(value):
    source = str(value or "").strip().lower()
    return source in {"sse", "szse", "bse", "cninfo"} or source.startswith(
        ("sse_", "szse_", "bse_", "cninfo_")
    )


def _date_text(value):
    if value is None:
        return None
    text = str(value).strip()
    if len(text) == 8 and text.isdigit():
        return f"{text[:4]}-{text[4:6]}-{text[6:8]}"
    if len(text) >= 10 and text[4:5] == "-" and text[7:8] == "-":
        return text[:10]
    return None


def _positive(value):
    if value is None or value == "":
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def _recover_at_text(value):
    return value.isoformat() if hasattr(value, "isoformat") else value


def _detail_field_state(value, diagnostic=None, fallback_status="retryable", retry_after=None):
    source_diagnostic = diagnostic if isinstance(diagnostic, dict) else {}
    if value not in (None, "") and (not isinstance(value, dict) or _has_business_exposures(value)):
        return {
            "status": "value",
            **{
                key: source_diagnostic[key]
                for key in (
                    "source", "as_of", "document_role", "document_url", "content_hash",
                    "parser_version", "candidate_scan_status", "classification_system",
                    "classification_version", "classification_code",
                )
                if source_diagnostic.get(key)
            },
        }
    state = {
        key: source_diagnostic.get(key)
        for key in (
            "status", "reason", "source", "as_of", "document_role", "document_url",
            "content_hash", "parser_version", "candidate_scan_status",
            "classification_system", "classification_version", "classification_code",
        )
        if source_diagnostic.get(key)
    }
    if state.get("status") in (None, "value"):
        state["status"] = fallback_status
    state.setdefault("retry_after", ((retry_after or _today_shanghai()) + timedelta(days=7)).isoformat())
    return state


# 暂停北交所新股。混合响应先排除，历史行保留但不再进入补全、重试或发布分母。
BSE_PREFIXES = ("92", "82", "83", "87", "43")


def paused_ipo(ts_code):
    text = str(ts_code or "").strip().upper()
    return text.endswith(".BJ") or text.startswith(BSE_PREFIXES)


def _active_ipo_sql(prefix):
    return (f"{prefix}market_code='CN' AND COALESCE({prefix}market_type,'') <> '北交所' "
            f"AND {prefix}security_code !~ '^({'|'.join(BSE_PREFIXES)})'")


ACTIVE_IPO_SQL = _active_ipo_sql("")
ACTIVE_IPO_H_SQL = _active_ipo_sql("h.")


def active_new_shares(rows):
    return [row for row in rows if not paused_ipo(row.get("ts_code"))]


def _market_fields(ts_code):
    code = str(ts_code or "").split(".")[0]
    if code.startswith("688"):
        return "科创板", "科创板"
    if code.startswith(("300", "301")):
        return "创业板", "创业板"
    if paused_ipo(ts_code):
        return "北交所", "北交所"
    if str(ts_code or "").endswith(".SH"):
        return "沪市主板", "沪市主板"
    return "深市主板", "深市主板"


def _industry_pe_state(code, value, diagnostic, prior_state, today):
    """行业PE告警例外只接受市场政策或有原文证据的未披露状态。"""
    if value not in (None, ""):
        return _detail_field_state(value, diagnostic)
    if _market_fields(code)[0] == "北交所":
        return {"status": "not_required", "reason": "bse_industry_pe_record_only"}
    prior = prior_state if isinstance(prior_state, dict) else {}
    proof = diagnostic if isinstance(diagnostic, dict) else {}
    from datetime import date as disclosure_date
    from urllib.parse import urlparse
    try:
        due = disclosure_date.fromisoformat(str(proof.get('disclosure_due') or ''))
    except ValueError:
        due = None
    cited = re.search(r'刊登发行公告日期(20\d{2})年(\d{1,2})月(\d{1,2})日',
                      re.sub(r'\s+', '', str((proof.get('evidence') or {}).get('snippet') or '')))
    try:
        cited_due = disclosure_date(*(int(value) for value in cited.groups())) if cited else None
    except ValueError:
        cited_due = None
    official_hosts={'sse':{'www.sse.com.cn','big5.sse.com.cn','static.sse.com.cn'},
                    'szse':{'disc.static.szse.cn','reportdocs.static.szse.cn','www.szse.cn'},'cninfo':{'static.cninfo.com.cn','www.cninfo.com.cn'}}
    if (proof.get('status') == 'not_disclosed' and proof.get('verified') is True
            and proof.get('source') in ('sse', 'szse', 'cninfo')
            and re.fullmatch(r'[a-f0-9]{64}', str(proof.get('content_hash') or ''))
            and str(proof.get('document_url') or '').startswith('https://')
            and urlparse(proof['document_url']).hostname in official_hosts.get(proof.get('source'),set())
            and re.fullmatch(r'\d{4}-\d{2}-\d{2}', str(proof.get('as_of') or ''))
            and proof['as_of'] <= today.isoformat()):
        if (proof.get('evidence') or {}).get('snippet') and due is not None and due == cited_due and due > today:
            return {**proof, 'retry_after': proof['disclosure_due']}
        if proof.get('reason') == 'official_issuance_announcement_not_published':
            return {**proof, 'retry_after': (today + timedelta(days=1)).isoformat()}
    if proof.get('status') == 'not_disclosed':
        proof = {**proof, 'status': 'retryable', 'reason': 'disclosure_due_recheck'}
    if (prior.get("status") == "not_disclosed" and prior.get("verified") is True
            and prior.get("document_url") and prior.get("content_hash")
            and (not prior.get('as_of') or str(prior['as_of']) <= today.isoformat())):
        if str(prior.get("disclosure_due") or "") > today.isoformat():
            return dict(prior)
        if prior.get("reason") == "official_issuance_announcement_not_published" and str(prior.get("retry_after") or "") > today.isoformat():
            return dict(prior)
    if prior.get("status") in ("not_disclosed", "not_required"):
        prior = {**prior, "status": "retryable", "reason": "disclosure_due_recheck"}
    state = _detail_field_state(None, proof or prior, "retryable", today)
    if state.get("reason") == "disclosure_due_recheck":
        # 到期复查不能被普通资料缺失的七天冷却推迟。
        state["retry_after"] = today.isoformat()
    return state


def _industry_pe_non_alerting(code, state, today):
    normalized = _industry_pe_state(code, None, {}, state, today)
    return normalized.get("status") in ("not_required", "not_disclosed")


def normalize_share(row):
    ts_code = str(row.get("ts_code") or "").strip()
    code = ts_code.split(".")[0]
    if not code:
        raise ValueError("new_share 返回空 ts_code")
    issue_price = _positive(row.get("price"))
    total_shares = _positive(row.get("amount"))
    online_shares = _positive(row.get("market_amount"))
    fund_raised = _positive(row.get("funds"))
    if fund_raised is None and total_shares and issue_price:
        fund_raised = round(total_shares * issue_price / 10000, 2)
    circulation_mv = None
    if online_shares and issue_price:
        circulation_mv = round(online_shares * issue_price / 10000, 2)
    market_type, board_key = _market_fields(ts_code)
    listing_date = _date_text(row.get("issue_date"))
    issue_pe = _positive(row.get("pe"))
    return {
        "security_code": code,
        "security_name": str(row.get("name") or "").strip(),
        "market_code": "CN",
        "market_type": market_type,
        "board_key": board_key,
        "ipo_date": _date_text(row.get("ipo_date")),
        "listing_date": listing_date,
        "issue_price": issue_price,
        "issue_pe": issue_pe,
        # 空值不能仅凭已上市/有发行价推断为亏损；亏损状态由发行公告原文确认。
        "issue_pe_status": "value" if issue_pe is not None else "pending",
        "fund_raised": fund_raised,
        "total_shares": total_shares,
        "online_shares": online_shares,
        "online_lottery_rate": _positive(row.get("ballot")),
        "subscribe_upper_limit": _positive(row.get("limit_amount")),
        "circulation_mv": circulation_mv,
        "ipo_status": "active",
        "source_payload": row,
    }


def tushare_query(api_name, params, fields, retries=2):
    return _tushare(api_name, params, fields)


def read_shared_sw_industry(cur, code, today):
    """只读取目标业务日已可见的共享申万 2021 分类。"""
    ts_code = resolve_canonical_code(code, asset_class="stock", conn=cur.connection)
    if not ts_code:
        raise ValueError(f"无法确定 {code} 的统一证券代码")
    cur.execute(
        """SELECT m.membership_id, ds.source_code,
                  TO_CHAR(COALESCE(GREATEST(m.valid_from,m.announced_at),
                          (m.created_at AT TIME ZONE 'Asia/Shanghai')::date),'YYYY-MM-DD') AS evidence_date,
                  root.industry_code, root.industry_name, l2.industry_code, l2.industry_name,
                  CASE WHEN leaf.level=3 THEN leaf.industry_code END,
                  CASE WHEN leaf.level=3 THEN leaf.industry_name END
             FROM core.instruments i
             JOIN core.company_instruments ci USING (instrument_id)
             JOIN core.company_industry_memberships m ON m.company_id=ci.company_id
             JOIN core.industry_nodes leaf ON leaf.industry_node_id=m.industry_node_id
             JOIN core.industry_taxonomies tax ON tax.taxonomy_id=leaf.taxonomy_id
             JOIN core.industry_nodes l2 ON l2.industry_node_id=CASE
                  WHEN leaf.level=2 THEN leaf.industry_node_id ELSE leaf.parent_id END
                  AND l2.taxonomy_id=tax.taxonomy_id AND l2.level=2
             JOIN core.industry_nodes root ON root.industry_node_id=l2.parent_id
                  AND root.taxonomy_id=tax.taxonomy_id AND root.level=1
             JOIN ops.data_sources ds ON ds.source_id=m.source_id
            WHERE i.canonical_code=%s AND i.market='CN' AND tax.taxonomy_code='SW2021'
              AND leaf.level IN (2,3)
              AND COALESCE(GREATEST(m.valid_from,m.announced_at),
                   (m.created_at AT TIME ZONE 'Asia/Shanghai')::date)<=%s::date
              AND (m.valid_to>%s::date OR (m.valid_to IS NULL AND m.is_current))
            ORDER BY evidence_date DESC, ds.priority ASC NULLS LAST, m.membership_id DESC
            LIMIT 1""",
        (ts_code, today, today),
    )
    row = cur.fetchone()
    if not row or not row[5] or not row[6]:
        return None
    return dict(zip(("shared_membership_id", "source", "classification_date", "l1_code",
                     "l1_name", "l2_code", "l2_name", "l3_code", "l3_name"), row),
                ts_code=ts_code)


def sync_sw_industry_taxonomies(cur, codes, today, raise_on_guard=False, require_shared=False):
    """同步共享层的申万路径，不改发行披露行业和行业 PE。"""
    codes = sorted({str(code or "").split(".")[0] for code in (codes or []) if code})
    result = {"attempted": 0, "updated": 0, "cached": 0, "pending_not_due": 0,
              "missing": 0, "failed": 0, "stopped": None}
    for code in codes:
        cur.execute(
            "SELECT source_payload->'industry_taxonomies'->'SW2021',listing_date,ipo_status "
            "FROM ipo_history WHERE security_code=%s",
            (code,),
        )
        row = cur.fetchone()
        stored = row[0] if row and isinstance(row[0], dict) else {}
        listing_date = str(row[1] or "")[:10] if row else ""
        today_text = today.isoformat()
        prelisting = bool(row and ((listing_date and listing_date > today_text)
                                  or (not listing_date and row[2] == "active")))
        listing_day = bool(row and listing_date == today_text and row[2] == "listed")
        pending_reason = ("prelisting_not_indexed" if prelisting else
                          "listing_day_not_indexed" if listing_day else None)
        fetched_at = str(stored.get("fetched_at") or "")[:10]
        evidence_date = str(stored.get("classification_date") or fetched_at)[:10]
        try:
            fresh = bool(stored.get("l2_code") and stored.get("l2_name")
                         and 0 <= (today - date.fromisoformat(evidence_date)).days <= 90)
        except ValueError:
            fresh = False
        try:
            item = read_shared_sw_industry(cur, code, today)
            if item and stored.get("shared_membership_id") == item["shared_membership_id"] and fresh:
                result["cached"] += 1
                continue
            if not item and fresh and not require_shared:
                result["cached"] += 1
                continue
            if (not item and pending_reason and stored.get("l2_code") and stored.get("l2_name")
                    and evidence_date > today_text):
                # 历史槽按当时可见性判定，但不能用当时的等待覆盖后来入库的真实路径。
                result["pending_not_due"] += 1
                continue
            if (not item and pending_reason and stored.get("status") == "pending_not_due"
                    and stored.get("reason") == pending_reason and fetched_at == today_text):
                result["pending_not_due"] += 1
                continue
            result["attempted"] += 1
            if not item and not pending_reason:
                result["missing"] += 1
                continue
            taxonomy = {
                "taxonomy_code": "SW2021",
                "fetched_at": _now_shanghai().isoformat(),
                **(item or {"status": "pending_not_due", "reason": pending_reason,
                            "source": "shared_industry"}),
            }
            if not item and listing_day:
                # 截止绑定已确认上市日，重试或重启不会延长窗口。
                taxonomy["recheck_on"] = (today + timedelta(days=1)).isoformat()
            cur.execute(
                """UPDATE ipo_history
                      SET source_payload=COALESCE(source_payload,'{}'::jsonb) || jsonb_build_object(
                            'industry_taxonomies',
                            COALESCE(source_payload->'industry_taxonomies','{}'::jsonb)
                              || jsonb_build_object('SW2021',%s::jsonb)),
                          updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')
                    WHERE security_code=%s""",
                (Json(taxonomy), code),
            )
            if cur.rowcount:
                result["pending_not_due" if not item else "updated"] += 1
            else:
                result["missing"] += 1
        except ExternalCallGuardError as exc:
            if raise_on_guard:
                raise
            result["stopped"] = {"code": exc.code, "recover_at": _recover_at_text(exc.recover_at)}
            break
        except Exception:
            result["failed"] += 1
    return result


def pg_connect():
    return psycopg2.connect(
        host=os.environ.get("PGHOST", "127.0.0.1"),
        port=int(os.environ.get("PGPORT", "5432")),
        user=os.environ.get("PGUSER", "postgres"),
        password=os.environ.get("PGPASSWORD", "postgres"),
        dbname=os.environ.get("PGDATABASE", "portfolio"),
        connect_timeout=10,
    )


def sync_window(cur, today):
    cur.execute(
        "SELECT last_success_date FROM ops.sync_cursors WHERE scope_key=%s AND dataset_code=%s",
        (SCOPE_KEY, DATASET_CODE),
    )
    row = cur.fetchone()
    if row and row[0]:
        return row[0] - timedelta(days=60), today + timedelta(days=90), False
    return today - timedelta(days=730), today + timedelta(days=90), True


def upsert_shares(cur, records, as_of=None):
    codes = [row["security_code"] for row in records]
    cur.execute("SELECT security_code FROM ipo_history WHERE security_code = ANY(%s)", (codes,))
    existing = {row[0] for row in cur.fetchall()}
    for record in records:
        as_of_text = as_of.isoformat() if hasattr(as_of, "isoformat") else _today_shanghai().isoformat()
        listing_text = str(record.get("listing_date") or "")[:10]
        record["ipo_status"] = "listed" if listing_text and listing_text <= as_of_text else "active"
        canonical = resolve_canonical_code(record["security_code"], "stock", cur.connection)
        if not canonical:
            raise ValueError(f"无法为 IPO 记录解析统一证券身份：{record['security_code']}")
        exchange = "SH" if canonical.endswith(".SH") else ("BJ" if canonical.endswith(".BJ") else "SZ")
        master = ensure_instrument(
            canonical,
            name=record.get("security_name") or canonical,
            asset_class="stock",
            market="CN",
            exchange_code=exchange,
            currency_code="CNY",
            list_date=record.get("listing_date"),
            status=record.get("ipo_status") or "active",
            raw_data={"ipo_history": True, "source_payload": record.get("source_payload") or {}},
            company_name=record.get("security_name") or canonical,
            conn=cur.connection,
        )
        record["instrument_id"] = master["instrument_id"]
    sql = """
        INSERT INTO ipo_history AS old (
          security_code,security_name,market_code,market_type,listing_date,board_key,updated_at,
          issue_price,issue_pe,fund_raised,total_shares,online_shares,online_lottery_rate,
          subscribe_upper_limit,circulation_mv,ipo_date,issue_pe_status,source_payload,
          instrument_id,ipo_status,ipo_status_at
        ) VALUES (
          %(security_code)s,%(security_name)s,%(market_code)s,%(market_type)s,%(listing_date)s,%(board_key)s,
          to_char(now(),'YYYY-MM-DD HH24:MI:SS'),%(issue_price)s,%(issue_pe)s,%(fund_raised)s,
          %(total_shares)s,%(online_shares)s,%(online_lottery_rate)s,%(subscribe_upper_limit)s,
          %(circulation_mv)s,%(ipo_date)s,%(issue_pe_status)s,%(source_payload)s,
          %(instrument_id)s,%(ipo_status)s,now()
        )
        ON CONFLICT (security_code) DO UPDATE SET
          security_name=COALESCE(NULLIF(EXCLUDED.security_name,''),old.security_name),
          market_code=COALESCE(NULLIF(EXCLUDED.market_code,''),old.market_code),
          market_type=COALESCE(NULLIF(EXCLUDED.market_type,''),old.market_type),
          listing_date=COALESCE(EXCLUDED.listing_date,old.listing_date),
          board_key=COALESCE(NULLIF(EXCLUDED.board_key,''),old.board_key),
          issue_price=COALESCE(EXCLUDED.issue_price,old.issue_price),
          issue_pe=COALESCE(EXCLUDED.issue_pe,old.issue_pe),
          fund_raised=COALESCE(EXCLUDED.fund_raised,old.fund_raised),
          total_shares=COALESCE(EXCLUDED.total_shares,old.total_shares),
          online_shares=COALESCE(EXCLUDED.online_shares,old.online_shares),
          online_lottery_rate=COALESCE(EXCLUDED.online_lottery_rate,old.online_lottery_rate),
          subscribe_upper_limit=COALESCE(EXCLUDED.subscribe_upper_limit,old.subscribe_upper_limit),
          circulation_mv=COALESCE(EXCLUDED.circulation_mv,old.circulation_mv),
          ipo_date=COALESCE(EXCLUDED.ipo_date,old.ipo_date),
          issue_pe_status=CASE WHEN EXCLUDED.issue_pe_status<>'pending' THEN EXCLUDED.issue_pe_status ELSE old.issue_pe_status END,
          instrument_id=COALESCE(EXCLUDED.instrument_id,old.instrument_id),
          ipo_status=CASE WHEN old.ipo_status='listed' OR EXCLUDED.ipo_status='listed' THEN 'listed'
                          ELSE COALESCE(NULLIF(EXCLUDED.ipo_status,''),old.ipo_status) END,
          ipo_status_at=now(),
          source_payload=COALESCE(old.source_payload,'{}'::jsonb) || EXCLUDED.source_payload,
          updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')
    """
    for record in records:
        params = dict(record)
        params["source_payload"] = Json(record["source_payload"])
        cur.execute(sql, params)
    return len([code for code in codes if code not in existing]), len([code for code in codes if code in existing])


def _tencent_first_close(code, listing_date, cur=None, instrument_id=None):
    qt_code = resolve_provider_code(code, "tencent", "quote_symbol", asset_class="stock",
                                    conn=cur.connection if cur is not None else None)
    if not qt_code:
        return None
    # 精确查询上市日未复权价格；较早上市的缺口不能落在最近30根日线之外。
    url = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={qt_code},day,{listing_date},{listing_date},1,"
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with guarded_urlopen(request, timeout=12, source="tencent", dataset=f"history-kline:{qt_code}:{listing_date}") as response:
        payload = json.loads(response.read().decode("utf-8"))
    data = payload.get("data", {})
    days = data.get(qt_code, {}).get("day") or []
    for item in days:
        if len(item) >= 3 and item[0] == listing_date:
            close = _positive(item[2])
            if close and cur is not None and instrument_id:
                cur.execute("SELECT source_id FROM ops.data_sources WHERE source_code='tencent'")
                source = cur.fetchone()
                if not source:
                    raise RuntimeError("缺少 tencent 数据源登记")
                raw = json.dumps({"url": url, "price_basis": "unadjusted", "response": payload},
                                 ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                cur.execute("""INSERT INTO ops.raw_records(source_id,dataset_code,source_key,payload,payload_hash)
                               VALUES(%s,'daily',%s,%s::jsonb,%s)
                               ON CONFLICT(source_id,dataset_code,source_key,payload_hash) DO NOTHING""",
                            (source[0], f"{qt_code}:{listing_date}", raw,
                             hashlib.sha256(raw.encode("utf-8")).hexdigest()))
                cur.execute("""INSERT INTO market.daily_bars(instrument_id,trade_date,source_id,close)
                               VALUES(%s,%s::date,%s,%s)
                               ON CONFLICT(instrument_id,trade_date,source_id) DO NOTHING""",
                            (instrument_id, listing_date, source[0], close))
            return close
    return None


def backfill_first_day(cur, now, raise_on_guard=False, business_date=None, only_codes=None,
                       retry_same_day=False, persist_progress=False):
    now = _now_shanghai(now)
    today = min(business_date or now.date(), now.date())
    scope_sql = " AND h.security_code=ANY(%s::text[])" if only_codes is not None else ""
    params = [today.isoformat()]
    if only_codes is not None:
        params.append(sorted(set(only_codes)))
    cur.execute("""
      SELECT h.security_code,h.listing_date,h.issue_price,h.first_day_last_attempt_at,
             h.instrument_id,b.close,b.source_id,b.ingested_at
        FROM ipo_history h
        LEFT JOIN LATERAL (
          SELECT d.close,d.source_id,d.ingested_at FROM market.daily_bars d
          JOIN ops.data_sources s ON s.source_id=d.source_id
          WHERE d.instrument_id=h.instrument_id
            AND d.trade_date=CASE WHEN h.listing_date ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN h.listing_date::date END
            AND d.close>0 AND s.source_code IN ('tushare','tencent')
          ORDER BY CASE s.source_code WHEN 'tushare' THEN 0 ELSE 1 END,d.ingested_at DESC LIMIT 1
        ) b ON true
       WHERE """ + ACTIVE_IPO_H_SQL + """ AND h.listing_date ~ '^\\d{4}-\\d{2}-\\d{2}$'
         AND h.listing_date <= %s AND h.ld_close_change IS NULL
    """ + scope_sql + " ORDER BY h.listing_date DESC,h.security_code", tuple(params))
    updated = attempted = local_updated = 0
    stopped = None
    candidates = [row for row in cur.fetchall()
                  if not (row[1] == now.date().isoformat() and now.time() < dt_time(15, 30))]
    remaining = []

    def save(row, close, origin):
        code, listing_text, issue_price, _, instrument_id, _, source_id, ingested_at = row
        if origin != "market.daily_bars":
            cur.execute("SELECT source_id FROM ops.data_sources WHERE source_code=%s", (origin,))
            source_id = cur.fetchone()[0]
        evidence = {"version": "ipo-first-day-v2", "trade_date": listing_text,
                    "issue_price": float(issue_price), "close": float(close), "price_basis": "unadjusted",
                    "origin": origin, "instrument_id": instrument_id,
                    "source_id": source_id,
                    "bar_ingested_at": str(ingested_at) if ingested_at else None}
        change = round((float(close) - float(issue_price)) / float(issue_price) * 100, 2)
        cur.execute("""UPDATE ipo_history SET ld_close_change=%s,first_day_last_attempt_at=now(),
                         source_payload=COALESCE(source_payload,'{}'::jsonb) || %s::jsonb,
                         updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')
                       WHERE security_code=%s AND market_code='CN' AND ld_close_change IS NULL""",
                    (change, Json({"first_day_performance": evidence}), code))

    # 全部本地恢复先完成，缺行情对象的Guard不能阻塞其余已入库事实。
    for row in candidates:
        if _positive(row[2]) and _positive(row[5]):
            save(row, row[5], "market.daily_bars")
            attempted += 1
            updated += 1
            local_updated += 1
        else:
            remaining.append(row)
    if persist_progress:
        cur.connection.commit()
    for row in remaining:
        code, listing_text, issue_price, last_attempt, instrument_id, _, _, _ = row
        if not _positive(issue_price) or not instrument_id:
            continue
        if not retry_same_day and last_attempt and _now_shanghai(last_attempt).date() == now.date():
            continue
        try:
            close = (_tushare_first_close(code, listing_text, cur, instrument_id)
                     if _market_fields(code)[0] == "北交所"
                     else _tencent_first_close(code, listing_text, cur, instrument_id))
        except ExternalCallGuardError as exc:
            if raise_on_guard:
                raise
            stopped = {"code": exc.code, "recover_at": _recover_at_text(exc.recover_at)}
            break
        except (urllib.error.URLError, TimeoutError, ValueError, KeyError):
            close = None
        attempted += 1
        if close:
            save(row, close, "tushare" if _market_fields(code)[0] == "北交所" else "tencent")
            updated += 1
        else:
            cur.execute("""UPDATE ipo_history SET first_day_retry_count=COALESCE(first_day_retry_count,0)+1,
                             first_day_last_attempt_at=now() WHERE security_code=%s""", (code,))
        if persist_progress:
            cur.connection.commit()
    return {"attempted": attempted, "updated": updated, "local_updated": local_updated,
            "pending": len(candidates) - updated, "stopped": stopped}


def _tushare_first_close(code, listing_date, cur, instrument_id):
    """北交所腾讯历史日线实测为空；复用Tushare daily和统一身份/Guard精确补缺。"""
    ts_code = resolve_provider_code(code, "tushare", "ts_code", asset_class="stock", conn=cur.connection)
    if not ts_code:
        return None
    target = listing_date.replace("-", "")
    rows = tushare_query("daily", {"ts_code": ts_code, "start_date": target, "end_date": target},
                         "ts_code,trade_date,open,high,low,close,vol,amount")
    for item in rows or []:
        if item.get("ts_code") != ts_code or _date_text(item.get("trade_date")) != listing_date:
            continue
        close = _positive(item.get("close"))
        if not close:
            continue
        cur.execute("SELECT source_id FROM ops.data_sources WHERE source_code='tushare'")
        source = cur.fetchone()
        if not source:
            raise RuntimeError("缺少 tushare 数据源登记")
        raw = json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        cur.execute("""INSERT INTO ops.raw_records(source_id,dataset_code,source_key,payload,payload_hash)
                       VALUES(%s,'daily',%s,%s::jsonb,%s)
                       ON CONFLICT(source_id,dataset_code,source_key,payload_hash) DO NOTHING""",
                    (source[0], f"{ts_code}:{target}", raw, hashlib.sha256(raw.encode("utf-8")).hexdigest()))
        cur.execute("""INSERT INTO market.daily_bars(instrument_id,trade_date,source_id,close)
                       VALUES(%s,%s::date,%s,%s)
                       ON CONFLICT(instrument_id,trade_date,source_id) DO NOTHING""",
                    (instrument_id, listing_date, source[0], close))
        return close
    return None


def normalize_stored_details(cur, today, target_date=None):
    """用已入库的主营文本恢复行业，并重算结构化赛道暴露；不访问外部接口。"""
    from ipo_lib_fetch import _split_embedded_industry
    from ipo_lib_sector import analyze_business_exposure

    clauses = [
        ACTIVE_IPO_SQL,
        "(NULLIF(main_business,'') IS NOT NULL OR NULLIF(industry,'') IS NOT NULL)",
        f"(main_business LIKE '%%所属行业%%' OR NULLIF(industry,'') IS NULL OR {BUSINESS_EXPOSURE_MISSING_SQL})",
    ]
    params = []
    if target_date:
        clauses.append("(ipo_date=%s OR listing_date=%s)")
        params.extend([target_date.isoformat(), target_date.isoformat()])
    cur.execute(
        """SELECT security_code,security_name,main_business,industry,business_exposure
             FROM ipo_history WHERE """ + " AND ".join(clauses), params,
    )
    updated = 0
    for code, name, main_business, industry, stored_exposure in cur.fetchall():
        business, embedded_industry = _split_embedded_industry(main_business)
        normalized_industry = str(industry or '').strip() or embedded_industry
        exposure = analyze_business_exposure(name or '', business, normalized_industry, stored=stored_exposure)
        old_exposure = stored_exposure if isinstance(stored_exposure, dict) else {}
        changed = (
            business != str(main_business or '').strip()
            or normalized_industry != str(industry or '').strip()
            or exposure != old_exposure
        )
        if not changed:
            continue
        cur.execute(
            """UPDATE ipo_history SET
                    main_business=COALESCE(NULLIF(%s,''),main_business),
                    industry=COALESCE(NULLIF(%s,''),industry),
                    business_exposure=COALESCE(%s::jsonb,business_exposure),
                    source_payload=COALESCE(source_payload,'{}'::jsonb)
                      || jsonb_build_object('profile_normalization',%s::jsonb),
                    updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')
                WHERE security_code=%s""",
            (business, normalized_industry, Json(exposure), Json({
                "normalized_on": today.isoformat(),
                "industry": normalized_industry,
                "business_exposure": exposure,
            }), code),
        )
        updated += 1
    return {"updated": updated}


def target_enrichment_codes(cur, target_date):
    """找出下一交易日缺资料的新股，并复查已有申万待收录记录。"""
    target_text = str(target_date)[:10]
    cur.execute(
        f"""
        SELECT security_code
          FROM ipo_history
         WHERE {ACTIVE_IPO_SQL}
           AND (((ipo_date=%s OR listing_date=%s)
           AND ({INDUSTRY_MISSING_SQL} OR NULLIF(main_business,'') IS NULL
                OR {BUSINESS_EXPOSURE_MISSING_SQL}
                OR industry_pe IS NULL))
                OR (source_payload->'industry_taxonomies'->'SW2021'->>'status'='pending_not_due'
                    AND COALESCE(ipo_status,'') IN ('active','listed')))
         ORDER BY CASE WHEN listing_date=%s THEN 0 ELSE 1 END, security_code
        """,
        (target_text, target_text, target_text),
    )
    return [str(row[0]).split('.')[0] for row in cur.fetchall() if row[0]]


def fill_target_details_from_local(cur, target_date, as_of):
    """先从已入库的股票主档和估值层补齐预测所需的行业、行业PE。"""
    target_text = str(target_date)[:10]
    cur.execute(
        """
        UPDATE ipo_history h
           SET industry=COALESCE(NULLIF(h.industry,''),NULLIF(i.raw_data->>'industry','')),
               source_payload=COALESCE(h.source_payload,'{}'::jsonb)
                 || jsonb_build_object('local_profile',jsonb_build_object(
                      'industry',NULLIF(i.raw_data->>'industry',''),
                      'source','core.instruments.raw_data',
                      'as_of',%s))
          FROM core.instruments i
         WHERE """ + ACTIVE_IPO_H_SQL + """
           AND (h.ipo_date=%s OR h.listing_date=%s)
           AND i.asset_class='stock'
           AND regexp_replace(i.canonical_code,'\\D','','g')=regexp_replace(h.security_code,'\\D','','g')
           AND NULLIF(i.raw_data->>'industry','') IS NOT NULL
           AND NULLIF(h.industry,'') IS NULL
        """,
        (str(as_of)[:10], target_text, target_text),
    )
    industry_rows = cur.rowcount

    cur.execute(
        """
        WITH latest AS (
          SELECT max(trade_date) AS trade_date
            FROM market.daily_valuations
           WHERE trade_date<=%s::date
        ), industry_pe AS (
          SELECT NULLIF(i.raw_data->>'industry','') AS industry,
                 percentile_cont(0.5) WITHIN GROUP (ORDER BY v.pe_ttm) AS pe
            FROM market.daily_valuations v
            JOIN core.instruments i ON i.instrument_id=v.instrument_id
            JOIN latest l ON l.trade_date=v.trade_date
           WHERE i.asset_class='stock'
             AND NULLIF(i.raw_data->>'industry','') IS NOT NULL
             AND v.pe_ttm>0 AND v.pe_ttm<10000
           GROUP BY NULLIF(i.raw_data->>'industry','')
        )
        UPDATE ipo_history h
           SET industry_pe=p.pe,
               source_payload=COALESCE(h.source_payload,'{}'::jsonb)
                 || jsonb_build_object('local_profile',jsonb_build_object(
                      'industry_pe',p.pe,
                      'source','market.daily_valuations',
                      'as_of',%s))
          FROM industry_pe p
         WHERE """ + ACTIVE_IPO_H_SQL + """
           AND (h.ipo_date=%s OR h.listing_date=%s)
           AND h.industry=p.industry
           AND h.industry_pe IS NULL
        """,
        (str(as_of)[:10], str(as_of)[:10], target_text, target_text),
    )
    pe_rows = cur.rowcount
    return {"industry_updated": industry_rows, "industry_pe_updated": pe_rows}


def same_day_target_attempted_codes(cur, today, target_date):
    target_text = str(target_date)[:10]
    from ipo_lib_fetch import _IPO_ISSUANCE_PARSER_VERSION

    cur.execute(
        """
        SELECT security_code
          FROM ipo_history
         WHERE """ + ACTIVE_IPO_SQL + """
           AND (ipo_date=%s OR listing_date=%s)
           AND data_quality_status->'enrichment'->>'attempted_on'=%s
           AND data_quality_status->'enrichment'->>'industry_parser_version'=%s
           AND COALESCE(data_quality_status->'enrichment'->>'error','')=''
        """,
        (target_text, target_text, today.isoformat(), _IPO_ISSUANCE_PARSER_VERSION),
    )
    return [str(row[0]).split('.')[0] for row in cur.fetchall() if row[0]]


def enrich_stock_missing_details(cur, today, target_date=None, retry_same_day=False, priority_codes=None,
                                 only_codes=None, skip_codes=None, include_result_fields=True,
                                 raise_on_guard=False, force_fields=None, persist_progress=False):
    """不限业务条数补全资料；当前发行优先，历史缺口按 Guard 边界续跑。"""
    today_text = today.isoformat()
    target_text = str(target_date)[:10] if target_date else ""
    priority_codes = sorted({str(code or '').split('.')[0] for code in (priority_codes or []) if code})
    only_codes = sorted({str(code or '').split('.')[0] for code in (only_codes or []) if code})
    skip_codes = sorted({str(code or '').split('.')[0] for code in (skip_codes or []) if code})
    force_fields = set(force_fields or []) & {"business_exposure", "industry", "industry_pe"}
    mandatory_gap = f"""({INDUSTRY_MISSING_SQL} OR NULLIF(main_business,'') IS NULL
              OR {BUSINESS_EXPOSURE_MISSING_SQL})"""
    cur.execute("""
      SELECT security_code,COALESCE(data_quality_status,'{}'::jsonb),industry,
             main_business,industry_pe,business_exposure,
             online_lottery_rate,oversubscribe_multiple,COALESCE(source_payload,'{}'::jsonb)
        FROM ipo_history
         WHERE """ + ACTIVE_IPO_SQL + """ AND ipo_date ~ '^\\d{4}-\\d{2}-\\d{2}$'
         AND (%s::boolean OR security_code=ANY(%s::text[]))
         AND (%s::boolean OR security_code <> ALL(%s::text[]))
         AND ((%s::boolean AND security_code=ANY(%s::text[])) OR """ + mandatory_gap + """ OR """
              + KNOWN_INDUSTRY_FALLBACK_SQL + """ OR (
              industry_pe IS NULL
              AND COALESCE(market_type,'') <> '北交所'
              AND (COALESCE(data_quality_status#>>'{field_states,industry_pe,retry_after}','') <= %s
                   OR (data_quality_status#>>'{field_states,industry_pe,reason}' = 'disclosure_due_recheck'
                       AND COALESCE(data_quality_status#>>'{field_states,industry_pe,as_of}','') <= %s))
         ))
         AND (COALESCE(data_quality_status->'enrichment'->>'attempted_on','') <> %s
              OR (%s::boolean AND security_code=ANY(%s::text[])))
       ORDER BY CASE WHEN security_code=ANY(%s::text[]) THEN 0
                     WHEN ipo_status='active' THEN 1 ELSE 2 END,
                CASE WHEN """ + mandatory_gap + """ THEN 0 ELSE 1 END,
                CASE WHEN ipo_date=%s OR listing_date=%s THEN 0
                     WHEN ipo_date>%s OR listing_date>%s THEN 1 ELSE 2 END,
                CASE WHEN ipo_date >= %s THEN ipo_date END ASC NULLS LAST,
                CASE WHEN listing_date >= %s THEN listing_date END ASC NULLS LAST,
                ipo_date DESC,security_code
    """, (not bool(only_codes), only_codes, not bool(skip_codes), skip_codes,
          bool(only_codes), only_codes, today_text, today_text, today_text, retry_same_day, priority_codes,
          priority_codes,
          target_text, target_text, target_text, target_text,
          target_text, target_text))
    candidates = cur.fetchall()

    from ipo_lib_fetch import fetch_stock_historical_detail, _IPO_ISSUANCE_PARSER_VERSION

    attempted = updated = failed = 0
    stopped = None
    for (code, prior_status, existing_industry, existing_business, existing_industry_pe,
         existing_exposure, existing_lottery_rate, existing_oversubscribe, existing_source_payload) in candidates:
        attempted += 1
        meta = {
            "attempted_on": today_text,
            "source": "stock_basic/exchange/cninfo/tushare/valuation",
            "industry_parser_version": _IPO_ISSUANCE_PARSER_VERSION,
        }
        detail = {}
        try:
            existing_source_payload = existing_source_payload if isinstance(existing_source_payload, dict) else {}
            existing_enrichment = existing_source_payload.get("historical_enrichment")
            existing_enrichment = existing_enrichment if isinstance(existing_enrichment, dict) else {}
            existing_status_enrichment = (prior_status or {}).get("enrichment", {})
            existing_status_enrichment = existing_status_enrichment if isinstance(existing_status_enrichment, dict) else {}
            existing_industry_diagnostic = existing_enrichment.get("industry_diagnostic")
            existing_industry_diagnostic = existing_industry_diagnostic if isinstance(existing_industry_diagnostic, dict) else {}
            stored_parser_version = (
                existing_status_enrichment.get("industry_parser_version")
                or existing_industry_diagnostic.get("parser_version")
                or (existing_enrichment.get("industry_evidence") or {}).get("parser_version")
                or existing_enrichment.get("ipo_announcement_parser_version")
            )
            industry_parser_reparse = bool(
                str(existing_industry or "").strip()
                and (stored_parser_version != _IPO_ISSUANCE_PARSER_VERSION
                     or not _valid_industry(existing_industry))
            )
            existing_industry_source = (
                existing_enrichment.get("industry_source") or existing_industry_diagnostic.get("source")
            )
            existing_pe_diagnostic = existing_enrichment.get("industry_pe_diagnostic")
            existing_pe_diagnostic = existing_pe_diagnostic if isinstance(existing_pe_diagnostic, dict) else {}
            existing_pe_source = (
                existing_enrichment.get("industry_pe_source") or existing_pe_diagnostic.get("source")
            )
            existing_classification = existing_industry_diagnostic.get("evidence")
            existing_classification = existing_classification if isinstance(existing_classification, dict) else {}
            has_existing_classification = any(
                existing_industry_diagnostic.get(key) or existing_classification.get(key)
                for key in ("classification_system", "classification_code")
            )
            unclassified_existing_industry = bool(
                str(existing_industry or '').strip() and not has_existing_classification
            )
            upgrade_candidate = (
                existing_industry_source == "tushare_stock_basic"
                or unclassified_existing_industry
            )
            missing_fields = []
            if not str(existing_industry or '').strip() or upgrade_candidate or industry_parser_reparse:
                missing_fields.append('industry')
            if (existing_industry_pe is None or upgrade_candidate) and not _industry_pe_non_alerting(
                    code, (prior_status or {}).get("field_states", {}).get("industry_pe"), today):
                missing_fields.append('industry_pe')
            if not str(existing_business or '').strip():
                missing_fields.append('main_business')
            if not _has_business_exposures(existing_exposure):
                missing_fields.append('business_exposure')
            missing_fields.extend(field for field in force_fields if field not in missing_fields)
            # 中签率与超额认购倍数为 0 只代表"尚未公布"（数据源占位），
            # 不能当成已有值而跳过补全。
            if include_result_fields and _positive(existing_lottery_rate) is None:
                missing_fields.append('online_lottery_rate')
            if include_result_fields and _positive(existing_oversubscribe) is None:
                missing_fields.append('oversubscribe_multiple')
            if force_fields:
                missing_fields = [field for field in missing_fields if field in force_fields]
            detail = fetch_stock_historical_detail(
                code, existing_industry, existing_business, missing_fields=missing_fields
            ) or {}
            official_industry_source = detail.get("industry_source")
            industry_evidence = detail.get("industry_evidence")
            official_industry = (
                (upgrade_candidate or industry_parser_reparse)
                and _is_official_ipo_source(official_industry_source)
                and isinstance(industry_evidence, dict)
                and bool(industry_evidence.get("snippet") and industry_evidence.get("url")
                         and industry_evidence.get("content_hash"))
            )
            replacement_diagnostic = detail.get("industry_diagnostic") or {}
            replacement_evidence = replacement_diagnostic.get("evidence") or {}
            replacement_has_classification = any(
                replacement_diagnostic.get(key) or replacement_evidence.get(key)
                for key in ("classification_system", "classification_code")
            )
            industry_upgrade = bool(
                official_industry
                and _valid_industry(detail.get("industry"))
                and (
                    existing_industry_source == "tushare_stock_basic"
                    or (unclassified_existing_industry and replacement_has_classification)
                    or (industry_parser_reparse and replacement_has_classification)
                )
            )
            official_pe_source = detail.get("industry_pe_source") or (
                detail.get("industry_pe_diagnostic") or {}
            ).get("source")
            official_pe = detail.get("industry_pe") is not None and _is_official_ipo_source(official_pe_source)
            keep_existing_official_pe = existing_industry_pe is not None and _is_official_ipo_source(existing_pe_source)
            clear_pe_after_upgrade = (
                industry_upgrade and existing_industry_pe is not None
                and not official_pe and not keep_existing_official_pe
            )
            replace_pe = bool(official_pe or clear_pe_after_upgrade)
            stored_detail = {
                key: value for key, value in detail.items()
                if value not in (None, "")
                and not (key.endswith("_diagnostic") and isinstance(value, dict)
                         and value.get("status") == "not_requested")
            }
            if industry_upgrade:
                industry_history = existing_enrichment.get("industry_upgrade_history")
                industry_history = list(industry_history) if isinstance(industry_history, list) else []
                industry_history.append({
                    "previous_value": str(existing_industry or "").strip(),
                    "previous_source": existing_industry_source,
                    "replacement_value": str(detail.get("industry") or "").strip(),
                    "replacement_source": official_industry_source,
                    "replacement_document_url": industry_evidence.get("url"),
                    "replacement_content_hash": industry_evidence.get("content_hash"),
                    "replacement_parser_version": industry_evidence.get("parser_version"),
                    "reason": (
                        "verified_official_industry_replaced_tushare_stock_basic_fallback"
                        if existing_industry_source == "tushare_stock_basic"
                        else "verified_official_classification_replaced_unclassified_industry"
                        if unclassified_existing_industry
                        else "verified_official_industry_reparsed_after_parser_version_change"
                    ),
                    "recorded_on": today_text,
                })
                stored_detail["industry_upgrade_history"] = industry_history
            if industry_upgrade and existing_industry_pe is not None and (clear_pe_after_upgrade or official_pe):
                pe_history = existing_enrichment.get("industry_pe_legacy_history")
                pe_history = list(pe_history) if isinstance(pe_history, list) else []
                pe_history.append({
                    "value": existing_industry_pe,
                    "source": existing_pe_source or "unknown",
                    "classification_system": existing_pe_diagnostic.get("classification_system"),
                    "classification_version": existing_pe_diagnostic.get("classification_version"),
                    "classification_code": existing_pe_diagnostic.get("classification_code"),
                    "reason": (
                        "official_pe_replaced_legacy_value"
                        if official_pe else
                        "legacy_pe_not_used_after_official_industry_upgrade_without_matching_classification"
                    ),
                    "recorded_on": today_text,
                })
                stored_detail["industry_pe_legacy_history"] = pe_history
            business_exposure = detail.get("business_exposure")
            resolved_industry = str(
                detail.get("industry") if industry_upgrade else existing_industry or detail.get("industry") or ''
            ).strip()
            resolved_business = max(
                (str(existing_business or '').strip(), str(detail.get("main_business") or '').strip()),
                key=len,
            )
            if official_pe:
                resolved_industry_pe = detail.get("industry_pe")
            elif industry_upgrade and not keep_existing_official_pe:
                resolved_industry_pe = None
            else:
                resolved_industry_pe = existing_industry_pe if existing_industry_pe is not None else detail.get("industry_pe")
            # 中签率与超额认购倍数不可能为 0：数据源在"尚未公布"时返回 0 而非空值。
            # 若把 0 当作有效值，写入侧 COALESCE 会把它当结果写回并长期维持，
            # 因此这里统一按缺失处理（与 build_row 的 _positive(ballot) 同口径）。
            detail_lottery_rate = _positive(detail.get("online_lottery_rate"))
            resolved_lottery_rate = detail_lottery_rate if detail_lottery_rate is not None else existing_lottery_rate
            detail_oversubscribe = _positive(detail.get("oversubscribe_multiple"))
            resolved_oversubscribe = detail_oversubscribe if detail_oversubscribe is not None else existing_oversubscribe
            resolved_exposure = business_exposure if _has_business_exposures(business_exposure) else existing_exposure
            if force_fields:
                if 'industry' not in force_fields:
                    industry_upgrade = industry_parser_reparse = False
                    resolved_industry = str(existing_industry or '').strip()
                    detail['industry'] = existing_industry
                    detail.pop('issue_pe_status', None)
                    if 'industry_pe' not in force_fields:
                        replace_pe = False
                        resolved_industry_pe = existing_industry_pe
                        detail['industry_pe'] = existing_industry_pe
                if force_fields == {'industry_pe'}:
                    stored_detail = {key: value for key, value in stored_detail.items()
                                     if key.startswith(('industry_pe', 'ipo_announcement', 'ipo_issuance'))}
                resolved_business = str(existing_business or '').strip()
                resolved_lottery_rate = existing_lottery_rate
                resolved_oversubscribe = existing_oversubscribe
                detail['main_business'] = existing_business
                detail_lottery_rate = existing_lottery_rate
                detail_oversubscribe = existing_oversubscribe
                if 'business_exposure' not in force_fields:
                    resolved_exposure = existing_exposure
                    business_exposure = None
                else:
                    # 字段定向只补产业链及其证据，不能顺带替换主营/行业/发行结果。
                    stored_detail = {key: value for key, value in stored_detail.items()
                                     if key in ('business_exposure', 'main_business_document',
                                                'main_business_source', 'main_business_diagnostic')}
            changed = (
                resolved_industry != str(existing_industry or '').strip()
                or industry_upgrade
                or industry_parser_reparse
                or resolved_business != str(existing_business or '').strip()
                or resolved_industry_pe != existing_industry_pe
                or resolved_lottery_rate != existing_lottery_rate
                or resolved_oversubscribe != existing_oversubscribe
                or resolved_exposure != existing_exposure
            )
            if changed:
                cur.execute("""
                  UPDATE ipo_history SET
                    industry=CASE WHEN %s::boolean THEN NULLIF(%s,'')
                                  ELSE COALESCE(NULLIF(industry,''),NULLIF(%s,'')) END,
                    industry_pe=CASE WHEN %s::boolean THEN %s
                                     ELSE COALESCE(industry_pe,%s) END,
                    issue_pe_status=CASE WHEN %s='loss' AND issue_pe IS NULL THEN 'loss' ELSE issue_pe_status END,
                    online_lottery_rate=COALESCE(%s,online_lottery_rate),
                    oversubscribe_multiple=COALESCE(%s,oversubscribe_multiple),
                    main_business=CASE
                      WHEN length(COALESCE(%s,'')) > length(COALESCE(main_business,'')) THEN %s
                      ELSE main_business END,
                    business_exposure=COALESCE(NULLIF(%s::jsonb,'{}'::jsonb),business_exposure),
                    source_payload=COALESCE(source_payload,'{}'::jsonb) || jsonb_build_object(
                      'historical_enrichment',
                      COALESCE(source_payload->'historical_enrichment','{}'::jsonb) || %s::jsonb),
                    updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')
                   WHERE security_code=%s
                """, (industry_upgrade, detail.get("industry"), detail.get("industry"),
                      replace_pe, resolved_industry_pe, detail.get("industry_pe"), detail.get("issue_pe_status"),
                      detail_lottery_rate,
                      detail_oversubscribe,
                      detail.get("main_business"), detail.get("main_business"),
                      Json(business_exposure) if _has_business_exposures(business_exposure) else None,
                      Json(stored_detail), code))
                updated += 1
                meta["updated_fields"] = [field for field in QUALITY_DETAIL_FIELDS if detail.get(field) not in (None, "")]
                if industry_upgrade and "industry" not in meta["updated_fields"]:
                    meta["updated_fields"].append("industry")
                if replace_pe and "industry_pe" not in meta["updated_fields"]:
                    meta["updated_fields"].append("industry_pe")
                meta["updated_fields"].extend(
                    field for field in ("online_lottery_rate", "oversubscribe_multiple")
                    if detail.get(field) not in (None, "")
                )
                if force_fields:
                    meta['updated_fields'] = sorted(force_fields)
                if (isinstance(business_exposure, dict) and business_exposure.get("exposures")
                        and "business_exposure" not in meta["updated_fields"]):
                    meta["updated_fields"].append("business_exposure")
            elif (detail.get("main_business_source")
                  or detail.get("main_business_diagnostic")
                  or detail.get("industry_pe_diagnostic")
                  or detail.get("industry_diagnostic")
                  or detail.get("industry_evidence")
                  or detail.get("industry_pe_evidence")
                  or detail.get("ipo_issuance_diagnostics")):
                # 值未变化时仍合并字段来源与原文证据，且不清掉历史证据。
                cur.execute("""
                  UPDATE ipo_history SET
                    issue_pe_status=CASE WHEN %s='loss' AND issue_pe IS NULL THEN 'loss' ELSE issue_pe_status END,
                    source_payload=COALESCE(source_payload,'{}'::jsonb) || jsonb_build_object(
                      'historical_enrichment',
                      COALESCE(source_payload->'historical_enrichment','{}'::jsonb) || %s::jsonb),
                    updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')
                   WHERE security_code=%s
                """, (detail.get("issue_pe_status"), Json(stored_detail), code))
                updated += 1
            else:
                meta["result"] = "no_new_value"
            field_states = {
                "industry": _detail_field_state(
                    resolved_industry if _valid_industry(resolved_industry) else None,
                    detail.get("industry_diagnostic"), "retryable", today
                ),
                "main_business": _detail_field_state(
                    resolved_business, detail.get("main_business_diagnostic"), "retryable", today
                ),
                "business_exposure": {"status": "value" if _has_business_exposures(resolved_exposure) else "retryable",
                    **({"reason": "prospectus_chain_not_parsed",
                        "document_url": (detail.get('main_business_document') or {}).get('url'),
                        "parser_version": ((detail.get('main_business_document') or {}).get('industry_chain') or {}).get('version')}
                       if not _has_business_exposures(resolved_exposure) else {})},
                "industry_pe": _industry_pe_state(
                    code, resolved_industry_pe, detail.get("industry_pe_diagnostic"),
                    (prior_status or {}).get("field_states", {}).get("industry_pe"), today
                ),
            }
            if resolved_industry_pe is None:
                field_states["industry_pe"].setdefault(
                    "reason", "insufficient_or_unmatched_industry_sample"
                )
            if force_fields:
                field_states = {**((prior_status or {}).get('field_states') or {}),
                                **{field: state for field, state in field_states.items() if field in force_fields}}
        except ExternalCallGuardError as exc:
            if raise_on_guard:
                raise
            stopped = {"code": exc.code, "recover_at": _recover_at_text(exc.recover_at)}
            attempted -= 1
            break
        except Exception as exc:
            failed += 1
            meta["error"] = str(exc)[:300]
            field_states = (prior_status or {}).get("field_states", {})
        previous_field_states = (prior_status or {}).get("field_states", {})
        for field, state in field_states.items():
            if not isinstance(state, dict) or state.get("status") == "value":
                continue
            previous = previous_field_states.get(field) if isinstance(previous_field_states, dict) else {}
            previous = previous if isinstance(previous, dict) else {}
            state.setdefault("first_unresolved_since", previous.get("first_unresolved_since") or today_text)
        cur.execute("""
          UPDATE ipo_history
             SET data_quality_status=COALESCE(data_quality_status,'{}'::jsonb)
               || jsonb_build_object('enrichment',%s::jsonb,'field_states',%s::jsonb)
           WHERE security_code=%s
        """, (Json(meta), Json(field_states), code))
        # 每只目标的事实与诊断一起提交；子进程超时后保留已完成进度。
        if persist_progress:
            cur.connection.commit()
        if detail.get("issuance_stopped"):
            stopped = detail["issuance_stopped"]
            break

    industry_taxonomy = ({"status": "not_run"} if force_fields else
                         sync_sw_industry_taxonomies(
                             cur, priority_codes or only_codes, today, raise_on_guard=raise_on_guard))

    remaining_scope = " AND security_code=ANY(%s::text[])" if only_codes else ""
    cur.execute(f"""
      SELECT
        count(*) FILTER (WHERE {INDUSTRY_MISSING_SQL}),
        count(*) FILTER (WHERE industry_pe IS NULL),
        count(*) FILTER (WHERE NULLIF(main_business,'') IS NULL),
        count(*) FILTER (WHERE {BUSINESS_EXPOSURE_MISSING_SQL})
      FROM ipo_history
       WHERE {ACTIVE_IPO_SQL} AND ipo_date ~ '^\\d{{4}}-\\d{{2}}-\\d{{2}}$'
    """ + remaining_scope, (only_codes,) if only_codes else ())
    counts = cur.fetchone()
    remaining_by_field = dict(zip(("industry", "industry_pe", "main_business", "business_exposure"),
                                  (int(value or 0) for value in counts)))
    remaining = sum(remaining_by_field.values())
    diagnostic_scope = " AND security_code=ANY(%s::text[])" if only_codes else ""
    cur.execute(f"""
      SELECT security_code,industry,industry_pe,main_business,business_exposure,
             COALESCE(data_quality_status,'{{}}'::jsonb)
        FROM ipo_history
       WHERE {ACTIVE_IPO_SQL} AND ipo_date ~ '^\\d{{4}}-\\d{{2}}-\\d{{2}}$'
         AND ({INDUSTRY_MISSING_SQL} OR industry_pe IS NULL
              OR NULLIF(main_business,'') IS NULL OR {BUSINESS_EXPOSURE_MISSING_SQL})
         {diagnostic_scope}
    """, (only_codes,) if only_codes else ())
    remaining_rows = cur.fetchall()
    reason_details = {
        field: defaultdict(lambda: {
            "count": 0, "security_codes": [], "earliest_unresolved_since": None,
            "earliest_retry_after": None,
        })
        for field in remaining_by_field
    }
    non_alerting_industry_pe = []
    for code, industry, industry_pe, main_business, exposure, status_payload in remaining_rows:
        payload = status_payload if isinstance(status_payload, dict) else {}
        states = payload.get("field_states") if isinstance(payload.get("field_states"), dict) else {}
        missing_values = {
            "industry": not _valid_industry(industry),
            "industry_pe": industry_pe is None,
            "main_business": not str(main_business or '').strip(),
            "business_exposure": not _has_business_exposures(exposure),
        }
        for field, missing in missing_values.items():
            if not missing:
                continue
            field_state = states.get(field) if isinstance(states.get(field), dict) else {}
            if field == "industry_pe" and _industry_pe_non_alerting(code, field_state, today):
                remaining_by_field[field] -= 1
                non_alerting_industry_pe.append(str(code))
                continue
            reason = field_state.get("reason") or field_state.get("status") or "not_attempted"
            if reason == "retryable" or reason == "value":
                reason = "not_attempted"
            aggregate = reason_details[field][reason]
            aggregate["count"] += 1
            aggregate["security_codes"].append(str(code))
            for output_key, input_key in (
                ("earliest_unresolved_since", "first_unresolved_since"),
                ("earliest_retry_after", "retry_after"),
            ):
                value = field_state.get(input_key)
                if value and (aggregate[output_key] is None or value < aggregate[output_key]):
                    aggregate[output_key] = value
    remaining = sum(remaining_by_field.values())
    diagnostic_summary = {
        "query_status": "succeeded",
        "remaining": remaining,
        "remaining_by_field": remaining_by_field,
        "non_alerting_industry_pe": sorted(non_alerting_industry_pe),
        "by_field_and_reason": {
            field: {
                reason: {
                    **values,
                    "security_codes": sorted(set(values["security_codes"])),
                }
                for reason, values in reasons.items()
            }
            for field, reasons in reason_details.items()
        },
    }
    return {"attempted": attempted, "updated": updated, "failed": failed, "remaining": remaining,
            "remaining_by_field": remaining_by_field, "diagnostic_summary": diagnostic_summary,
            "stopped": stopped, "industry_taxonomy": industry_taxonomy}


def update_quality(cur, today, include_enrichment=True, only_codes=None):
    query = """
      SELECT security_code,security_name,ipo_date,listing_date,issue_price,total_shares,online_shares,
             online_lottery_rate,oversubscribe_multiple,subscribe_upper_limit,fund_raised,circulation_mv,
             issue_pe,issue_pe_status,industry,industry_pe,main_business,business_exposure,ld_close_change,
             COALESCE(data_quality_status,'{}'::jsonb)
        FROM ipo_history
       WHERE """ + ACTIVE_IPO_SQL + """ AND ipo_date ~ '^\\d{4}-\\d{2}-\\d{2}$'
    """
    params = ()
    if only_codes is not None:
        target_codes = sorted({str(code or '').split('.')[0] for code in only_codes if code})
        query += " AND security_code=ANY(%s::text[])"
        params = (target_codes,)
    cur.execute(query, params)
    missing_records = 0
    missing_fields = 0
    for row in cur.fetchall():
        values = dict(zip(("security_code", "security_name", "ipo_date", "listing_date", "issue_price", "total_shares",
                           "online_shares", "online_lottery_rate", "oversubscribe_multiple",
                           "subscribe_upper_limit", "fund_raised",
                           "circulation_mv", "issue_pe", "issue_pe_status", "industry", "industry_pe",
                           "main_business", "business_exposure", "ld_close_change", "prior_status"), row))
        missing = [field for field in QUALITY_BASE_FIELDS if values.get(field) in (None, "")]
        if not str(values.get("security_code") or "").strip() or not str(values.get("security_name") or "").strip():
            missing.append("identity")
        ipo_text = str(values.get("ipo_date") or "")[:10]
        listing_text = str(values.get("listing_date") or "")[:10]
        valid_ipo = len(ipo_text) == 10 and ipo_text[4] == "-" and ipo_text[7] == "-" and ipo_text.replace("-", "").isdigit()
        valid_listing = not listing_text or (len(listing_text) == 10 and listing_text[4] == "-" and listing_text[7] == "-" and listing_text.replace("-", "").isdigit())
        if not valid_ipo:
            missing.append("ipo_date")
        if not valid_listing:
            missing.append("listing_date")
        if values.get("issue_pe") in (None, "") and values.get("issue_pe_status") != "loss":
            missing.append("issue_pe")
        prior = values.get("prior_status") if isinstance(values.get("prior_status"), dict) else {}
        prior_field_states = prior.get("field_states") if isinstance(prior.get("field_states"), dict) else {}
        prior_field_states = dict(prior_field_states)
        prior_field_states["industry_pe"] = _industry_pe_state(
            values["security_code"], values.get("industry_pe"), {},
            prior_field_states.get("industry_pe"), today
        )
        exposure = values.get("business_exposure")
        if include_enrichment and not _valid_industry(values.get("industry")):
            prior_field_states["industry"] = {"status": "retryable", "reason": "invalid_industry_name"}
            if values.get("industry") not in (None, ""):
                missing.append("industry")
        if include_enrichment:
            for field in QUALITY_DETAIL_FIELDS:
                prior_state = prior_field_states.get(field) if isinstance(prior_field_states.get(field), dict) else {}
                if (values.get(field) in (None, "") and prior_state.get("status") != "source_unavailable"
                        and not (field == "industry_pe" and _industry_pe_non_alerting(
                            values["security_code"], prior_state, today))):
                    missing.append(field)
            if not _has_business_exposures(exposure):
                missing.append("business_exposure")
        listed = bool(listing_text) and valid_listing and listing_text <= today.isoformat()
        pending = []
        if prior_field_states["industry_pe"].get("status") == "not_disclosed":
            pending.append("industry_pe")
        if not listed:
            if values.get("listing_date") in (None, ""):
                pending.append("listing_date")
            for field in ("online_lottery_rate", "oversubscribe_multiple"):
                if values.get(field) in (None, ""):
                    pending.append(field)
            missing = [field for field in missing if field not in pending]
        elif values.get("ld_close_change") in (None, ""):
            missing.append("ld_close_change")
        field_states = dict(prior_field_states)
        if include_enrichment:
            for field in QUALITY_DETAIL_FIELDS:
                if values.get(field) not in (None, "") and (field != "industry" or _valid_industry(values.get(field))):
                    field_states[field] = {"status": "value"}
                elif field not in field_states:
                    field_states[field] = {"status": "retryable"}
            field_states["business_exposure"] = {
                "status": "value" if _has_business_exposures(exposure) else "retryable"
            }
        status = {
            "status": "missing" if missing else "complete",
            "missing_fields": missing,
            "pending_not_due": pending,
            "stage": "listed" if listed else "subscribed",
            "checked_at": _now_shanghai().isoformat(timespec="seconds"),
            "field_states": field_states,
        }
        if prior.get("enrichment"):
            status["enrichment"] = prior["enrichment"]
        cur.execute("UPDATE ipo_history SET data_quality_status=%s WHERE security_code=%s",
                    (Json(status), values["security_code"]))
        if missing:
            missing_records += 1
            missing_fields += len(missing)
    return {"missing_records": missing_records, "missing_fields": missing_fields}


def enrichment_cooldown(result, today):
    """只在本轮未尝试且全部剩余字段都有未来复查时间时继续等待。"""
    if result.get('attempted') or result.get('failed') or result.get('stopped'):
        return None
    groups = (result.get('diagnostic_summary') or {}).get('by_field_and_reason') or {}
    dates, count = [], 0
    for reasons in groups.values():
        for item in reasons.values():
            retry = item.get('earliest_retry_after')
            try:
                retry_day = date.fromisoformat(str(retry))
            except (ValueError, TypeError):
                return None
            if retry_day <= today:
                return None
            dates.append(retry_day.isoformat())
            count += int(item.get('count', 0))
    if count <= 0 or count != int(result.get('remaining', 0)):
        return None
    return min(dates) + 'T00:00:00+08:00'


def _targeted_stage_complete(result, target_codes, target_fields=None):
    expected = len({str(code or '').split('.')[0] for code in target_codes if code})
    taxonomy = result.get("industry_taxonomy") if isinstance(result.get("industry_taxonomy"), dict) else {}
    remaining = (sum(int(result.get("remaining_by_field", {}).get(field, 0) or 0) for field in target_fields)
                 if target_fields else int(result.get("remaining", 0) or 0))
    return (
        remaining == 0
        and
        int(result.get("attempted", 0) or 0) == expected
        and int(result.get("failed", 0) or 0) == 0
        and result.get("stopped") is None
        and (bool(target_fields) or ((int(taxonomy.get("updated", 0) or 0) + int(taxonomy.get("cached", 0) or 0)
             + int(taxonomy.get("pending_not_due", 0) or 0)) == expected
        and int(taxonomy.get("missing", 0) or 0) == 0
        and int(taxonomy.get("failed", 0) or 0) == 0
        and taxonomy.get("stopped") is None))
    )


def mark_cursor(cur, today, error=None):
    if error:
        cur.execute("""
          INSERT INTO ops.sync_cursors(scope_key,dataset_code,last_attempt_at,last_error,retry_count,updated_at)
          VALUES(%s,%s,now(),%s,1,now())
          ON CONFLICT(scope_key,dataset_code) DO UPDATE SET last_attempt_at=now(),last_error=EXCLUDED.last_error,
            retry_count=ops.sync_cursors.retry_count+1,updated_at=now()
        """, (SCOPE_KEY, DATASET_CODE, str(error)[:500]))
    else:
        cur.execute("""
          INSERT INTO ops.sync_cursors(scope_key,dataset_code,last_success_date,last_source_update,last_attempt_at,last_error,retry_count,updated_at)
          VALUES(%s,%s,%s,now(),now(),'',0,now())
          ON CONFLICT(scope_key,dataset_code) DO UPDATE SET
            last_success_date=GREATEST(ops.sync_cursors.last_success_date,EXCLUDED.last_success_date),
            last_source_update=now(),last_attempt_at=now(),last_error='',retry_count=0,updated_at=now()
        """, (SCOPE_KEY, DATASET_CODE, today))


def start_ingestion_run(cur, start, end, today):
    cur.execute("SELECT source_id FROM ops.data_sources WHERE source_code='tushare' LIMIT 1")
    source = cur.fetchone()
    if not source:
        raise RuntimeError("缺少 tushare 数据源登记")
    cur.execute(
        """INSERT INTO ops.ingestion_runs(source_id,dataset_code,request_range,status)
           VALUES(%s,%s,%s,'running') RETURNING run_id""",
        (source[0], DATASET_CODE, Json({
            "business_date": today.isoformat(),
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
        })),
    )
    return int(cur.fetchone()[0])


def finish_ingestion_run(cur, run_id, status, row_count=0, error=""):
    cur.execute(
        """UPDATE ops.ingestion_runs
              SET status=%s,row_count=%s,error_message=%s,finished_at=now()
            WHERE run_id=%s""",
        (status, int(row_count or 0), str(error or "")[:500], run_id),
    )


def record_raw_new_share(cur, raw_rows, run_id):
    """保存每次 new_share 原始响应；同载荷幂等，载荷变化保留新版本。"""
    cur.execute("SELECT source_id FROM ops.data_sources WHERE source_code='tushare' LIMIT 1")
    source = cur.fetchone()
    if not source:
        raise RuntimeError("缺少 tushare 数据源登记")
    saved = 0
    for raw in raw_rows or []:
        code = str(raw.get("ts_code") or "").strip()
        if not code:
            raise ValueError("new_share 原始响应缺少 ts_code")
        payload_text = json.dumps(raw, ensure_ascii=False, sort_keys=True, default=str, separators=(",", ":"))
        cur.execute(
            """INSERT INTO ops.raw_records(run_id,source_id,dataset_code,source_key,payload,payload_hash)
               VALUES(%s,%s,%s,%s,%s::jsonb,%s)
               ON CONFLICT(source_id,dataset_code,source_key,payload_hash) DO NOTHING""",
            (run_id, source[0], DATASET_CODE, code,
             payload_text, hashlib.sha256(payload_text.encode("utf-8")).hexdigest()),
        )
        saved += cur.rowcount
    return saved


def next_trade_date(cur, today):
    cur.execute(
        """SELECT trade_date::text FROM market.trade_calendar
            WHERE exchange='SSE' AND is_open=true AND trade_date>%s::date
            ORDER BY trade_date LIMIT 1""",
        (today.isoformat(),),
    )
    row = cur.fetchone()
    if not row:
        raise RuntimeError(f"trade_calendar 没有 {today.isoformat()} 之后的已入库交易日，拒绝发布 IPO 事实分区")
    return str(row[0])[:10]


def _set_hash(codes):
    normalized = sorted({str(code or "").split(".")[0] for code in codes if code})
    return hashlib.sha256("\n".join(normalized).encode("utf-8")).hexdigest(), normalized


def publication_quality(cur, records, today, run_id):
    target_date = next_trade_date(cur, today)
    source_apply = {row["security_code"] for row in records if row.get("ipo_date") == target_date}
    source_listing = {row["security_code"] for row in records if row.get("listing_date") == target_date}
    cur.execute(
        """SELECT security_code,security_name,ipo_date,listing_date,issue_price,total_shares,online_shares,
                      online_lottery_rate,subscribe_upper_limit,fund_raised,circulation_mv,issue_pe,issue_pe_status
             FROM ipo_history
            WHERE """ + ACTIVE_IPO_SQL + """ AND (ipo_date=%s OR listing_date=%s)""",
        (target_date, target_date),
    )
    db_rows = cur.fetchall()
    db_apply = {row[0] for row in db_rows if row[2] == target_date}
    db_listing = {row[0] for row in db_rows if row[3] == target_date}
    missing_identity = sorted({row[0] for row in db_rows if not row[0] or not str(row[1] or "").strip()})
    missing_base = []
    for row in db_rows:
        values = dict(zip(("security_code", "security_name", "ipo_date", "listing_date", "issue_price",
                           "total_shares", "online_shares", "online_lottery_rate", "subscribe_upper_limit",
                           "fund_raised", "circulation_mv", "issue_pe", "issue_pe_status"), row))
        missing = [field for field in QUALITY_PUBLICATION_FIELDS if values.get(field) in (None, "")]
        if values.get("issue_pe") in (None, "") and values.get("issue_pe_status") != "loss":
            missing.append("issue_pe")
        if not str(values.get("security_code") or "").strip() or not str(values.get("security_name") or "").strip():
            missing.append("identity")
        if missing:
            missing_base.append({"security_code": values.get("security_code"), "fields": sorted(set(missing))})
    source_with_listing = {row["security_code"] for row in records if row.get("listing_date")}
    if source_with_listing:
        cur.execute(
            """SELECT security_code FROM ipo_history
                WHERE """ + ACTIVE_IPO_SQL + """ AND security_code=ANY(%s) AND (listing_date IS NULL OR listing_date='')""",
            (list(source_with_listing),),
        )
        unpersisted_listing = sorted(row[0] for row in cur.fetchall())
    else:
        unpersisted_listing = []
    cur.execute(
        """SELECT COUNT(*) FROM ipo_history
            WHERE """ + ACTIVE_IPO_SQL + """ AND ipo_date ~ '^\\d{4}-\\d{2}-\\d{2}$'
              AND ipo_date<=%s AND (listing_date IS NULL OR listing_date='')""",
        (today.isoformat(),),
    )
    missing_listing_date_count = int(cur.fetchone()[0] or 0)
    all_codes = source_apply | source_listing | db_apply | db_listing
    security_set_hash, security_codes = _set_hash(all_codes)
    errors = []
    if source_apply != db_apply:
        errors.append(f"申购集合不一致 source={sorted(source_apply)} db={sorted(db_apply)}")
    if source_listing != db_listing:
        errors.append(f"上市集合不一致 source={sorted(source_listing)} db={sorted(db_listing)}")
    if unpersisted_listing:
        errors.append(f"上游已有上市日但事实表仍为空：{unpersisted_listing}")
    if missing_identity:
        errors.append(f"目标日证券缺代码或名称：{missing_identity}")
    if missing_base:
        errors.append(f"目标日基础发行事实缺失：{missing_base}")
    if errors:
        raise RuntimeError("IPO事实质量门禁失败：" + "；".join(errors))
    cur.execute(
        f"""SELECT count(*) FROM ipo_history
            WHERE {ACTIVE_IPO_SQL} AND (ipo_date=%s OR listing_date=%s)
              AND ({INDUSTRY_MISSING_SQL} OR NULLIF(main_business,'') IS NULL
                OR {BUSINESS_EXPOSURE_MISSING_SQL})""",
        (target_date, target_date),
    )
    enrichment_missing_count = int(cur.fetchone()[0] or 0)
    return {
        "quality_status": "passed",
        "enrichment_quality_status": "partial" if enrichment_missing_count else "passed",
        "enrichment_missing_count": enrichment_missing_count,
        "enrichment_checked_at": None,
        "target_date": target_date,
        "apply_security_count": len(db_apply),
        "listing_security_count": len(db_listing),
        "security_count": len(db_apply | db_listing),
        "security_codes": security_codes,
        "security_set_hash": security_set_hash,
        "ingestion_run_id": run_id,
        "missing_listing_date_count": missing_listing_date_count,
        "source_missing_listing_date_count": sum(1 for row in records if row.get("ipo_date") and not row.get("listing_date")),
        "unpersisted_listing_date_count": len(unpersisted_listing),
    }


def _refresh_new_share_snapshot(cur, today):
    """晚间先刷新一次 new_share，覆盖 Tushare 19 点后的发行公告变更。"""
    start, end, _ = sync_window(cur, today)
    run_id = start_ingestion_run(cur, start, end, today)
    fields = "ts_code,sub_code,name,ipo_date,issue_date,amount,market_amount,price,pe,limit_amount,funds,ballot"
    raw_rows = tushare_query(
        "new_share",
        {"start_date": start.strftime("%Y%m%d"), "end_date": end.strftime("%Y%m%d")},
        fields,
    )
    if not raw_rows:
        finish_ingestion_run(cur, run_id, "empty", 0, "new_share 返回空结果")
        return {"fetched": 0, "inserted": 0, "refreshed": 0, "verified_empty": True, "ingestion_run_id": run_id}
    raw_rows = active_new_shares(raw_rows)
    records = [normalize_share(row) for row in raw_rows]
    codes = [row["security_code"] for row in records]
    if len(codes) != len(set(codes)):
        raise RuntimeError("晚间 new_share 返回重复证券代码")
    record_raw_new_share(cur, raw_rows, run_id)
    inserted, refreshed = upsert_shares(cur, records, today)
    mark_cursor(cur, today)
    finish_ingestion_run(cur, run_id, "success", len(records))
    current_codes = [row["security_code"] for row in records if row.get("ipo_status") != "listed"]
    return {
        "fetched": len(records), "inserted": inserted, "refreshed": refreshed,
        "ingestion_run_id": run_id,
        "window_start": start.isoformat(), "window_end": end.isoformat(),
        "current_security_codes": current_codes,
    }


def run(today=None, mode="core"):
    today = today or _today_shanghai()
    connection = pg_connect()
    run_id = None
    try:
        if mode in ("prediction_ready", "enrichment"):
            with connection.cursor() as cur:
                first_day = {"attempted": 0, "updated": 0, "pending": 0, "stopped": None}
                if mode == "enrichment":
                    try:
                        first_day = backfill_first_day(cur, _now_shanghai(), raise_on_guard=True, business_date=today,
                                                       persist_progress=True)
                    except ExternalCallGuardError:
                        connection.commit()
                        raise
                    # 首日表现独立提交，后续资料超时或交易日历缺口不回滚它。
                    connection.commit()
                target_date = next_trade_date(cur, today)
                local_profile = fill_target_details_from_local(cur, target_date, today)
                normalized = normalize_stored_details(cur, today)
                target_codes = target_enrichment_codes(cur, target_date)
                refreshed_snapshot = {
                    "current_security_codes": target_codes,
                    "target_date": target_date,
                }
                # 首日表现已独立提交；资料阶段仍优先处理当前发行对象，再补历史欠账。
                try:
                    if mode == "prediction_ready" and not target_codes:
                        enrichment = {
                            "attempted": 0, "updated": 0, "failed": 0, "remaining": 0,
                            "remaining_by_field": {}, "stopped": None,
                            "industry_taxonomy": {"attempted": 0, "updated": 0, "cached": 0,
                                                  "missing": 0, "failed": 0, "stopped": None},
                        }
                        first_day = {"attempted": 0, "updated": 0, "pending": 0, "stopped": None}
                    else:
                        skip_codes = (
                            same_day_target_attempted_codes(cur, today, target_date)
                            if mode == "enrichment" else []
                        )
                        enrichment = enrich_stock_missing_details(
                            cur, today, target_date=target_date, retry_same_day=True,
                            priority_codes=target_codes,
                            only_codes=target_codes if mode == "prediction_ready" else None,
                            skip_codes=skip_codes,
                            include_result_fields=mode == "enrichment",
                            raise_on_guard=True,
                            persist_progress=True,
                        )
                except ExternalCallGuardError:
                    # 已完成的资料补全先提交；随后把原始 Guard 错误交给 Node/Worker 进入 waiting_external。
                    connection.commit()
                    raise
                quality = update_quality(cur, today)
            connection.commit()
            stage_complete = (
                int(enrichment.get("failed", 0)) == 0
                and int(enrichment.get("remaining", 0)) == 0
                and enrichment.get("stopped") is None
                and int((enrichment.get("industry_taxonomy") or {}).get("missing", 0)) == 0
                and int((enrichment.get("industry_taxonomy") or {}).get("failed", 0)) == 0
                and (enrichment.get("industry_taxonomy") or {}).get("stopped") is None
                and int(first_day.get("pending", 0)) == 0
                and first_day.get("stopped") is None
            )
            stage_error = None if stage_complete else (
                f"{mode} 阶段未完成：资料剩余 {int(enrichment.get('remaining', 0))} 项，"
                f"资料失败 {int(enrichment.get('failed', 0))} 项，二级行业待补 "
                f"{int((enrichment.get('industry_taxonomy') or {}).get('missing', 0)) + int((enrichment.get('industry_taxonomy') or {}).get('failed', 0))} 项，"
                f"首日表现待补 {int(first_day.get('pending', 0))} 项"
            )
            cooldown = enrichment_cooldown(enrichment, today) if mode == 'enrichment' and not stage_complete and not first_day.get('pending') and not first_day.get('stopped') and not (enrichment.get('industry_taxonomy') or {}).get('missing') and not (enrichment.get('industry_taxonomy') or {}).get('failed') and not (enrichment.get('industry_taxonomy') or {}).get('stopped') else None
            return {
                "ok": stage_complete, "mode": mode, "dataAsOf": today.isoformat(),
                **({'continuationRequired': True, 'nextAttemptAt': cooldown,
                    'pendingStages': ['enrichment'], 'waitReason': 'field_recheck_cooldown'} if cooldown else {}),
                "stageComplete": stage_complete,
                "status": "succeeded" if stage_complete else "partial",
                "error": stage_error,
                "errorCode": None if stage_complete else "DATASET_INCOMPLETE",
                "publishDatasetCodes": [],
                "targetDate": target_date,
                "refreshed_snapshot": refreshed_snapshot,
                "local_profile": local_profile,
                "normalization": normalized,
                "first_day": first_day, "enrichment": enrichment, "quality": quality,
                "publishDatasets": False,
            }
        with connection.cursor() as cur:
            start, end, bootstrap = sync_window(cur, today)
            run_id = start_ingestion_run(cur, start, end, today)
        connection.commit()
        fields = "ts_code,sub_code,name,ipo_date,issue_date,amount,market_amount,price,pe,limit_amount,funds,ballot"
        raw_rows = tushare_query(
            "new_share",
            {"start_date": start.strftime("%Y%m%d"), "end_date": end.strftime("%Y%m%d")},
            fields,
        )
        if not raw_rows:
            raise RuntimeError(f"Tushare new_share 在 {start}~{end} 返回空结果，已拒绝推进水位")
        raw_rows = active_new_shares(raw_rows)
        records = [normalize_share(row) for row in raw_rows]
        codes = [row["security_code"] for row in records]
        if len(codes) != len(set(codes)):
            raise RuntimeError("Tushare new_share 返回重复证券代码")
        with connection.cursor() as cur:
            record_raw_new_share(cur, raw_rows, run_id)
            inserted, refreshed = upsert_shares(cur, records, today)
            quality = update_quality(cur, today, include_enrichment=False)
            dataset_diagnostics = publication_quality(cur, records, today, run_id)
            mark_cursor(cur, today)
            finish_ingestion_run(cur, run_id, "success", len(records))
        connection.commit()
        return {
            "ok": True, "mode": "core", "source": "tushare.new_share", "bootstrap": bootstrap,
            "publishDatasetCodes": ["ipo_history"],
            "window_start": start.isoformat(), "window_end": end.isoformat(),
            "fetched": len(records), "inserted": inserted, "refreshed": refreshed,
            "completed_fields": max(0, refreshed + inserted - quality["missing_records"]),
            "quality": quality, "calendar_diff": 0, "dataAsOf": today.isoformat(),
            "datasetDiagnostics": {"ipo_history": dataset_diagnostics},
        }
    except Exception as exc:
        connection.rollback()
        try:
            with connection.cursor() as cur:
                if mode == "core":
                    mark_cursor(cur, today, exc)
                    if run_id is not None:
                        finish_ingestion_run(cur, run_id, "failed", 0, exc)
            connection.commit()
        except Exception:
            connection.rollback()
        raise
    finally:
        connection.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--today", help="测试用业务日期 YYYY-MM-DD")
    parser.add_argument("--mode", choices=("core", "prediction_ready", "enrichment"), default="core")
    parser.add_argument("--target-codes", default="", help="仅预览指定代码的资料缺口，逗号分隔")
    parser.add_argument("--target-fields", default="", help="定向字段，支持 business_exposure、industry、industry_pe、ld_close_change、sw2021（共享行业）")
    parser.add_argument("--apply-targeted", action="store_true", help="对 --target-codes 执行定向补齐；生产使用前必须备份并取得授权")
    parser.add_argument("--confirm-production", action="store_true", help="生产定向补齐确认；必须同时取得用户授权")
    args = parser.parse_args()
    target_codes = [item.strip().split('.')[0] for item in args.target_codes.split(',') if item.strip()]
    if any(paused_ipo(code) for code in target_codes):
        parser.error("北交所新股采集已暂停，请移除对应目标")
    target_fields = [item.strip() for item in args.target_fields.split(',') if item.strip()]
    if set(target_fields) - {"business_exposure", "industry", "industry_pe", "ld_close_change", "sw2021"}:
        parser.error("--target-fields 仅支持 business_exposure、industry、industry_pe、ld_close_change、sw2021")
    for independent_field in ("ld_close_change", "sw2021"):
        if independent_field in target_fields and target_fields != [independent_field]:
            parser.error(f"{independent_field} 是独立阶段，不可混合资料字段")
    if target_fields and not target_codes:
        parser.error("--target-fields 必须同时传入 --target-codes")
    if target_fields and not args.apply_targeted:
        parser.error("--target-fields 仅用于确认后的定向补齐")
    if target_fields and args.mode != "enrichment":
        parser.error("--target-fields 仅支持 enrichment 模式")
    if args.apply_targeted and not target_codes:
        parser.error("--apply-targeted 必须同时传入 --target-codes")
    if args.apply_targeted and os.getenv("NODE_ENV") == "production" and not args.confirm_production:
        parser.error("生产定向补齐必须同时传入 --confirm-production")
    if target_codes:
        connection = pg_connect()
        try:
            with connection.cursor() as cur:
                cur.execute("""SELECT security_code,security_name,industry,main_business,industry_pe,business_exposure,data_quality_status
                                 FROM ipo_history WHERE security_code=ANY(%s::text[]) ORDER BY security_code""", (target_codes,))
                rows = cur.fetchall()
                preview = [{
                    "security_code": row[0], "security_name": row[1], "industry": row[2],
                    "main_business": row[3], "industry_pe": row[4], "business_exposure": row[5],
                    "data_quality_status": row[6],
                } for row in rows]
                if not args.apply_targeted:
                    print(json.dumps({"ok": True, "mode": "preview", "targets": preview}, ensure_ascii=False, default=str))
                    return
                if target_fields == ["sw2021"]:
                    today = date.fromisoformat(args.today) if args.today else _today_shanghai()
                    cur.execute("""SELECT security_code FROM ipo_history WHERE market_code='CN'
                                   AND security_code=ANY(%s::text[])""", (target_codes,))
                    codes = [row[0] for row in cur.fetchall()]
                    taxonomy = sync_sw_industry_taxonomies(cur, codes, today, require_shared=True)
                    stage_complete = (taxonomy["updated"] + taxonomy["cached"] == len(set(target_codes)))
                    connection.commit()
                    print(json.dumps({
                        "ok": stage_complete, "mode": "targeted", "stageComplete": stage_complete,
                        "status": "succeeded" if stage_complete else "partial",
                        "error": None if stage_complete else "定向申万分类未取得全部目标的共享路径",
                        "codes": target_codes, "targetFields": target_fields, "industry_taxonomy": taxonomy,
                        "publishDatasets": False, "publishDatasetCodes": [],
                        "externalCalls": get_external_call_stats()["total"],
                        "externalSources": get_external_call_stats()["sources"],
                    }, ensure_ascii=False, default=str))
                    return
                if target_fields == ["ld_close_change"]:
                    today = date.fromisoformat(args.today) if args.today else _today_shanghai()
                    result = backfill_first_day(cur, _now_shanghai(), business_date=today, only_codes=target_codes,
                                               retry_same_day=True, persist_progress=True)
                    cur.execute("""SELECT security_code FROM ipo_history WHERE market_code='CN'
                                   AND security_code=ANY(%s::text[]) AND ld_close_change IS NOT NULL""",
                                (target_codes,))
                    completed = {row[0] for row in cur.fetchall()}
                    result["remaining_codes"] = sorted(set(target_codes) - completed)
                    stage_complete = not result["remaining_codes"] and result["stopped"] is None
                    connection.commit()
                    print(json.dumps({
                        "ok": stage_complete, "mode": "targeted", "stageComplete": stage_complete,
                        "status": "succeeded" if stage_complete else "partial",
                        "error": None if stage_complete else "定向首日涨幅未完整处理全部目标",
                        "codes": target_codes, "targetFields": target_fields, "result": result,
                        "first_day": result, "publishDatasets": False, "publishDatasetCodes": [],
                        "externalCalls": get_external_call_stats()["total"],
                        "externalSources": get_external_call_stats()["sources"],
                    }, ensure_ascii=False, default=str))
                    return
                result = enrich_stock_missing_details(
                    cur, date.fromisoformat(args.today) if args.today else _today_shanghai(),
                    retry_same_day=True, priority_codes=target_codes, only_codes=target_codes,
                    include_result_fields=not bool(target_fields), force_fields=target_fields,
                    persist_progress=True,
                )
                quality = update_quality(cur, date.fromisoformat(args.today) if args.today else _today_shanghai(), only_codes=target_codes)
            connection.commit()
            stage_complete = _targeted_stage_complete(result, target_codes, target_fields)
            print(json.dumps({
                "ok": stage_complete, "mode": "targeted", "stageComplete": stage_complete,
                "status": "succeeded" if stage_complete else "partial",
                "error": None if stage_complete else "定向资料未完整处理全部目标",
                "codes": target_codes, "targetFields": target_fields, "result": result, "quality": quality,
                "externalCalls": get_external_call_stats()["total"],
                "externalSources": get_external_call_stats()["sources"],
                "publishDatasets": False, "publishDatasetCodes": [],
            }, ensure_ascii=False, default=str))
            return
        finally:
            connection.close()
    today = datetime.strptime(args.today, "%Y-%m-%d").date() if args.today else None
    try:
        result = run(today, args.mode)
        result.update({"externalCalls": get_external_call_stats()["total"], "externalSources": get_external_call_stats()["sources"]})
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    except Exception as exc:
        recover_at = getattr(exc, "recover_at", None)
        if hasattr(recover_at, "isoformat"):
            recover_at = recover_at.isoformat()
        print(json.dumps({
            "ok": False,
            "error": str(exc),
            "errorCode": getattr(exc, "code", None),
            "errorType": getattr(exc, "error_type", None),
            "source": getattr(exc, "source", None),
            "dataset": getattr(exc, "dataset", None),
            "apiName": getattr(exc, "api_name", None),
            "recoverAt": recover_at,
            "tokenFingerprint": getattr(exc, "token_fingerprint", None),
            "credentialProfile": getattr(exc, "credential_profile", None),
            "budgetWindow": getattr(exc, "budget_window", None),
            "externalCalls": get_external_call_stats()["total"],
            "externalSources": get_external_call_stats()["sources"],
        }, ensure_ascii=False, separators=(",", ":")), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
