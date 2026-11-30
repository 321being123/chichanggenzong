# -*- coding: utf-8 -*-
"""可转债估值纯推理算子（4A 无库无网无游标）：stdin JSON -> stdout JSON。"""
import datetime as _dt
import json
import math
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import pandas as pd
from server.scripts import convertibleBondValuation as val


def _json_clean(value):
    if value is None:
        return None
    if isinstance(value, (bool, str)):
        return value
    if isinstance(value, (int,)):
        return int(value)
    if isinstance(value, (float,)):
        if math.isnan(value) or math.isinf(value):
            return None
        return float(value)
    if hasattr(value, "item"):
        return _json_clean(value.item())
    if isinstance(value, (_dt.date, _dt.datetime, pd.Timestamp)):
        return value.isoformat()[:10]
    if isinstance(value, dict):
        return {str(k): _json_clean(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_clean(v) for v in value]
    try:
        if pd.isna(value):
            return None
    except Exception:
        pass
    return str(value)


def _clean_rows(rows):
    out = []
    for r in rows:
        cleaned = _json_clean(r)
        if cleaned.get("calculated_at") == "now()":
            cleaned.pop("calculated_at", None)
        out.append(cleaned)
    return out


def _resolve_model(model_spec):
    if not model_spec:
        return None
    rel_path = model_spec.get("model_file_rel_path") or model_spec.get("model_version")
    model_dir = val._resolve_model_dir(rel_path)
    if not model_dir.exists():
        raise RuntimeError(f"活动模型文件不存在: {model_dir}")
    sha_db = model_spec.get("model_sha256")
    if sha_db:
        sha_now = val._sha256_of_dir(model_dir)
        if sha_now != sha_db:
            raise RuntimeError(f"活动模型 SHA-256 不一致（db={sha_db[:8]} now={sha_now[:8]}），拒绝推算")
    return {
        "model_version": model_spec["model_version"],
        "model_path": str(model_dir),
        "yearly": model_spec.get("yearly_metadata") or {},
    }


def _parse_profiles(raw_profiles):
    out = {}
    for code, p in (raw_profiles or {}).items():
        item = dict(p)
        for key in ("maturity_date", "conv_end_date", "conv_stop_date",
                    "stock_delist_date", "bond_list_date", "bond_delist_date"):
            v = item.get(key)
            if isinstance(v, str) and v:
                item[key] = _dt.date.fromisoformat(v[:10])
        out[code] = item
    return out


def _compute_alert_transitions(rows, prev_map, active_alerts_by_iid, market_cycle, prev_market_cycle, expected_market_str):
    transitions = []
    if not rows:
        return transitions
    trade_date = rows[0]["trade_date"]
    for r in rows:
        iid = r.get("instrument_id")
        if iid is None:
            continue
        iid_key = str(iid)
        mv = r.get("model_version")
        prev_row = (prev_map or {}).get(iid_key) or (prev_map or {}).get(iid)
        prev_states = set(
            (item["alert_type"], item["current_state"])
            for item in ((active_alerts_by_iid or {}).get(iid_key) or [])
        )
        target_states = val._alert_state_of(r, prev_row=prev_row, market_cycle=market_cycle)
        if r.get("data_status") == "完整" and expected_market_str and r["trade_date"] < expected_market_str:
            target_states["数据过期"] = r["trade_date"]
        model_changed = bool(prev_row and prev_row.get("mv") and prev_row.get("mv") != mv)
        for atype, cur_state in target_states.items():
            if (atype, cur_state) in prev_states:
                continue
            if model_changed or val._previous_snapshot_has_state(atype, cur_state, prev_row, prev_market_cycle):
                continue
            transitions.append({
                "action": "trigger",
                "instrument_id": int(iid),
                "trade_date": trade_date,
                "alert_type": atype,
                "alert_level": val.LEVEL_OF.get(atype, "关注"),
                "previous_state": prev_row.get("eval") if prev_row else "",
                "current_state": cur_state,
                "trigger_payload": {"valuation_percentile": _json_clean(r.get("valuation_percentile"))},
                "model_version": mv,
                "is_active": True,
            })
        for (atype, pstate) in sorted(prev_states):
            if atype not in target_states:
                recovery_type = "估值脱离高位" if atype == "估值进入高位" else atype + "（恢复）"
                recovery_state = "低于p80" if atype == "估值进入高位" else "恢复"
                transitions.append({
                    "action": "recover",
                    "instrument_id": int(iid),
                    "trade_date": trade_date,
                    "resolve_alert_type": atype,
                    "alert_type": recovery_type,
                    "alert_level": "信息",
                    "previous_state": pstate,
                    "current_state": recovery_state,
                    "trigger_payload": {},
                    "model_version": mv,
                    "is_active": False,
                })
    return transitions


def run_payload(payload):
    facts = payload.get("facts") or []
    if not facts:
        raise RuntimeError("没有核心字段完整的可转债行情日，等待上游补齐")
    facts_df = pd.DataFrame(facts)
    prepared = val.prepare_data(facts_df)
    index = val._build_index(prepared)
    full = val._full_universe(prepared)
    model = _resolve_model(payload.get("model"))
    if not model:
        raise RuntimeError("尚未启用估值模型，请先运行 train 并 enable")

    safety_map = val.build_safety_map_from_records(payload.get("safety_records") or [])
    ratings_map = val.build_ratings_map_from_rows(payload.get("ratings_rows") or [])
    online_profiles = _parse_profiles(payload.get("profiles") or {})
    hist_profiles = _parse_profiles(payload.get("historical_profiles") or payload.get("profiles") or {})

    backfill_dates = payload.get("backfill_dates") or []
    safety_by_date = payload.get("safety_by_date") or {}
    backfill_batches = []
    for d in backfill_dates:
        hist_safety = val.build_safety_map_from_records(safety_by_date.get(d) or [])
        rows = val.compute_daily_rows(
            d, prepared, model, full, hist_safety, ratings_map,
            is_historical=True, index=index, profile_map=hist_profiles,
        )
        backfill_batches.append({
            "trade_date": d,
            "is_historical": True,
            "rows": _clean_rows(rows),
        })

    target_date = payload.get("target_date")
    if not target_date:
        latest = val.latest_usable_trade_date(prepared)
        if latest is None:
            raise RuntimeError("没有核心字段完整的可转债行情日，等待上游补齐")
        target_date = latest.isoformat()

    target_rows = val.compute_daily_rows(
        target_date, prepared, model, full, safety_map, ratings_map,
        is_historical=False, index=index, profile_map=online_profiles,
    )
    cleaned_target = _clean_rows(target_rows)
    transitions = []
    if payload.get("generate_alerts"):
        transitions = _compute_alert_transitions(
            cleaned_target,
            payload.get("prev_snapshots") or {},
            payload.get("active_alerts") or {},
            payload.get("market_cycle"),
            payload.get("prev_market_cycle"),
            payload.get("expected_market_str") or "",
        )
    return {
        "ok": True,
        "target_date": target_date,
        "backfill_batches": backfill_batches,
        "target_rows": cleaned_target,
        "alert_transitions": transitions,
    }


def main():
    raw = sys.stdin.read()
    payload = json.loads(raw) if raw.strip() else {}
    result = run_payload(payload)
    sys.stdout.write(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
