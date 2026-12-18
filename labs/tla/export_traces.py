#!/usr/bin/env python3
"""Export real TLC counterexamples and Mini-DST traces to playground/data/traces.json.

Runs all 4 TLC configurations via run_tlc.py and all 3 deterministic Mini-DST
scenarios via labs/mini-dst/mini_dst.py, producing a deterministic,
path-free, timestamp-free JSON bundle for the browser playground.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

TLA_DIR = Path(__file__).resolve().parent
REPO_ROOT = TLA_DIR.parent.parent
MINI_DST_DIR = REPO_ROOT / "labs" / "mini-dst"
DEFAULT_OUT = REPO_ROOT / "playground" / "data" / "traces.json"

if str(TLA_DIR) not in sys.path:
    sys.path.insert(0, str(TLA_DIR))
if str(MINI_DST_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_DST_DIR))

import mini_dst
import run_tlc

_CONST_ASSIGN_RE = re.compile(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$")
_LINE_RANGE_RE = re.compile(r"line\s+(\d+),\s+col\s+\d+\s+to\s+line\s+(\d+)")

TLA_MODEL_META: tuple[dict[str, Any], ...] = (
    {
        "id": "tikv-hibernate",
        "module": "TiKVHibernate",
        "chapter": "DIST-07",
        "title": "TiKV Hibernated Regions 休眠护栏验证",
        "summary": (
            "3 节点 Multi-Raft Region 进入静默休眠省心跳；验证全员追平门禁"
            "（RequireCaughtUp）与后台失联巡检（EnableStaleCheck）两道工业护栏。"
        ),
        "spec": "TiKVHibernate.tla",
        "safe_cfg": "TiKVHibernate.cfg",
        "buggy_cfg": "TiKVHibernateBuggy.cfg",
        "guards": [
            {
                "name": "RequireCaughtUp",
                "description": "Leader 仅在全部副本存活且日志追平后才允许进入 hibernate 休眠",
            },
            {
                "name": "EnableStaleCheck",
                "description": "休眠期间由 peer-stale-state-check 巡检失联主节点并唤醒重选",
            },
        ],
    },
    {
        "id": "parallel-commits",
        "module": "ParallelCommits",
        "chapter": "DIST-13",
        "title": "CockroachDB Parallel Commits 1-RTT 并发提交验证",
        "summary": (
            "协调者并发写入 W1、W2 写意图与 STAGING 事务记录并在 1 RTT 乐观返回 COMMITTED；"
            "验证协调者崩溃后竞争恢复者必须全量扫描写意图（RequireIntentRecoveryScan）。"
        ),
        "spec": "ParallelCommits.tla",
        "safe_cfg": "ParallelCommits.cfg",
        "buggy_cfg": "ParallelCommitsBuggy.cfg",
        "guards": [
            {
                "name": "RequireIntentRecoveryScan",
                "description": "遇到 STAGING 记录时必须逐个核验 in_flight_writes 并写入防晚到墓碑",
            },
        ],
    },
)

MINI_DST_SCENARIOS: tuple[dict[str, Any], ...] = (
    {
        "id": "no-current-term-commit",
        "bug": "no-current-term-commit",
        "seed": 4,
        "ticks": 2500,
        "chapter": "DIST-06",
        "title": "Figure 8 旧任期日志提前提交（no-current-term-commit, seed=4）",
    },
    {
        "id": "stale-matched-idx",
        "bug": "stale-matched-idx",
        "seed": 56,
        "ticks": 2500,
        "chapter": "DIST-07",
        "title": "跨任期残留 match_index 误判多数派（stale-matched-idx, seed=56）",
    },
    {
        "id": "healthy-reference",
        "bug": "none",
        "seed": 4,
        "ticks": 2500,
        "chapter": "DIST-18",
        "title": "全护栏健康基线参考轨迹（bug=none, seed=4）",
    },
)


def _parse_cfg_constants(cfg_path: Path) -> dict[str, Any]:
    constants: dict[str, Any] = {}
    in_constants = False
    for raw_line in cfg_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.split("\\*")[0].strip()
        if not line:
            continue
        if line in ("CONSTANTS", "CONSTANT"):
            in_constants = True
            continue
        if line.startswith(
            (
                "SPECIFICATION",
                "INIT",
                "NEXT",
                "INVARIANTS",
                "INVARIANT",
                "CHECK_DEADLOCK",
            )
        ):
            in_constants = False
            continue
        if in_constants:
            match = _CONST_ASSIGN_RE.match(line)
            if match:
                constants[match.group(1)] = run_tlc.parse_tla_value(match.group(2))
    return constants


def _compute_state_diff(
    prev_vars: dict[str, Any] | None, cur_vars: dict[str, Any]
) -> list[dict[str, Any]]:
    if prev_vars is None:
        return []
    diffs: list[dict[str, Any]] = []
    for var_name in sorted(cur_vars):
        before = prev_vars.get(var_name)
        after = cur_vars[var_name]
        if before != after:
            diffs.append({"var": var_name, "before": before, "after": after})
    return diffs


def _annotate_trace(states: list[dict[str, Any]]) -> list[dict[str, Any]]:
    annotated: list[dict[str, Any]] = []
    prev_vars: dict[str, Any] | None = None
    for state in states:
        loc = state.get("location")
        line_start: int | None = None
        line_end: int | None = None
        if isinstance(loc, str):
            match = _LINE_RANGE_RE.search(loc)
            if match:
                line_start = int(match.group(1))
                line_end = int(match.group(2))
        cur_vars = state["vars"]
        annotated.append(
            {
                "num": state["num"],
                "action": state["action"],
                "location": loc,
                "line_start": line_start,
                "line_end": line_end,
                "vars": cur_vars,
                "diff": _compute_state_diff(prev_vars, cur_vars),
            }
        )
        prev_vars = cur_vars
    return annotated


def _export_tla_models(tla_dir: Path = TLA_DIR) -> dict[str, Any]:
    java = run_tlc.find_java()
    jar, _sha = run_tlc.ensure_tla2tools_jar()
    models: dict[str, Any] = {}

    for meta in TLA_MODEL_META:
        spec_path = tla_dir / meta["spec"]
        source_lines = spec_path.read_text(encoding="utf-8").splitlines()
        safe_res = run_tlc.run_tlc(
            meta["spec"],
            meta["safe_cfg"],
            tla_dir=tla_dir,
            java_bin=java,
            jar_path=jar,
        )
        buggy_res = run_tlc.run_tlc(
            meta["spec"],
            meta["buggy_cfg"],
            tla_dir=tla_dir,
            java_bin=java,
            jar_path=jar,
        )
        if not safe_res.passed or safe_res.violated:
            raise RuntimeError(
                f"Expected safe config {meta['safe_cfg']} to pass, got {safe_res}"
            )
        if not buggy_res.violated or len(buggy_res.states) < 3:
            raise RuntimeError(
                f"Expected buggy config {meta['buggy_cfg']} to violate invariant, got {buggy_res}"
            )

        models[meta["id"]] = {
            "id": meta["id"],
            "module": meta["module"],
            "chapter": meta["chapter"],
            "title": meta["title"],
            "summary": meta["summary"],
            "spec_file": meta["spec"],
            "guards": meta["guards"],
            "source": source_lines,
            "safe": {
                "config": meta["safe_cfg"],
                "constants": _parse_cfg_constants(tla_dir / meta["safe_cfg"]),
                "passed": safe_res.passed,
                "violated": safe_res.violated,
                "states_generated": safe_res.states_generated,
                "distinct_states": safe_res.distinct_states,
                "depth": safe_res.depth,
            },
            "buggy": {
                "config": meta["buggy_cfg"],
                "constants": _parse_cfg_constants(tla_dir / meta["buggy_cfg"]),
                "passed": buggy_res.passed,
                "violated": buggy_res.violated,
                "violated_invariant": buggy_res.violated_invariant,
                "states_generated": buggy_res.states_generated,
                "distinct_states": buggy_res.distinct_states,
                "depth": buggy_res.depth,
                "trace": _annotate_trace(buggy_res.states),
            },
        }
    return models


def _export_mini_dst_traces() -> dict[str, Any]:
    exported: dict[str, Any] = {}
    for scenario in MINI_DST_SCENARIOS:
        trace = mini_dst.export_trace(
            bug=scenario["bug"],
            seed=scenario["seed"],
            ticks=scenario["ticks"],
        )
        exported[scenario["id"]] = {
            "id": scenario["id"],
            "chapter": scenario["chapter"],
            "title": scenario["title"],
            **trace,
        }
    return exported


def build_traces_bundle(tla_dir: Path = TLA_DIR) -> dict[str, Any]:
    """Build the complete deterministic traces.json dictionary."""
    return {
        "schema_version": "1.0",
        "tla": _export_tla_models(tla_dir=tla_dir),
        "mini_dst": _export_mini_dst_traces(),
    }


def write_traces_bundle(out_path: Path = DEFAULT_OUT) -> dict[str, Any]:
    """Generate and write traces.json deterministically to out_path."""
    bundle = build_traces_bundle()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(bundle, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    out_path.write_text(payload, encoding="utf-8")
    return bundle


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Export real TLC and Mini-DST traces to playground/data/traces.json."
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=DEFAULT_OUT,
        help="Output JSON path (default: playground/data/traces.json).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    bundle = write_traces_bundle(out_path=args.out)
    tla_summary = ", ".join(
        f"{k}(safe={v['safe']['distinct_states']} states, "
        f"buggy={len(v['buggy']['trace'])} steps)"
        for k, v in sorted(bundle["tla"].items())
    )
    dst_summary = ", ".join(
        f"{k}(violated={v['violated']}, steps={len(v['steps'])})"
        for k, v in sorted(bundle["mini_dst"].items())
    )
    print(f"[export_traces] wrote {args.out}")
    print(f"  TLA+: {tla_summary}")
    print(f"  Mini-DST: {dst_summary}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
