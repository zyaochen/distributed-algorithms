"""Regression tests for labs/tla/ TLC suite and playground/data/traces.json."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

TLA_DIR = Path(__file__).resolve().parent
REPO_ROOT = TLA_DIR.parent.parent
MINI_DST_DIR = REPO_ROOT / "labs" / "mini-dst"
TRACES_PATH = REPO_ROOT / "playground" / "data" / "traces.json"

for _p in (str(TLA_DIR), str(MINI_DST_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import mini_dst
import run_tlc


class TestTLAValueParser(unittest.TestCase):
    def test_parse_nested_records_and_primitives(self) -> None:
        raw = (
            '[ c1 |-> [W1 |-> "UNSCANNED", W2 |-> "FOUND"], '
            'c2 |-> [W1 |-> "MISSING", W2 |-> "UNSCANNED"] ]'
        )
        parsed = run_tlc.parse_tla_value(raw)
        self.assertEqual(
            parsed,
            {
                "c1": {"W1": "UNSCANNED", "W2": "FOUND"},
                "c2": {"W1": "MISSING", "W2": "UNSCANNED"},
            },
        )
        self.assertIs(run_tlc.parse_tla_value("TRUE"), True)
        self.assertIs(run_tlc.parse_tla_value("FALSE"), False)
        self.assertEqual(run_tlc.parse_tla_value("42"), 42)
        self.assertEqual(run_tlc.parse_tla_value('{1, 2, "a"}'), [1, 2, "a"])
        self.assertEqual(run_tlc.parse_tla_value("<<10, 20>>"), [10, 20])
        self.assertEqual(
            run_tlc.parse_tla_value('("n1" :> TRUE @@ "n2" :> FALSE)'),
            {"n1": True, "n2": False},
        )


class TestTLCTracesBundle(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if not TRACES_PATH.is_file():
            raise AssertionError(
                f"Expected generated traces bundle at {TRACES_PATH}; run export_traces.py first."
            )
        cls.raw_text = TRACES_PATH.read_text(encoding="utf-8")
        cls.bundle = json.loads(cls.raw_text)

    def test_no_machine_paths_in_bundle(self) -> None:
        self.assertNotIn("/Users/", self.raw_text)
        self.assertNotIn("/home/", self.raw_text)
        self.assertEqual(self.bundle["schema_version"], "1.0")

    def test_tla_models_structure_and_invariants(self) -> None:
        tla = self.bundle["tla"]
        self.assertEqual(set(tla.keys()), {"tikv-hibernate", "parallel-commits"})

        expected_invs = {
            "tikv-hibernate": ("TiKVHibernate.tla", "HibernateSafety"),
            "parallel-commits": ("ParallelCommits.tla", "AtomicCommitSafety"),
        }
        for model_id, (spec_file, inv_name) in expected_invs.items():
            model = tla[model_id]
            self.assertEqual(model["spec_file"], spec_file)
            on_disk_lines = (
                (TLA_DIR / spec_file).read_text(encoding="utf-8").splitlines()
            )
            self.assertEqual(model["source"], on_disk_lines)

            safe = model["safe"]
            self.assertTrue(safe["passed"])
            self.assertFalse(safe["violated"])
            self.assertGreater(safe["distinct_states"], 0)
            self.assertGreaterEqual(safe["states_generated"], safe["distinct_states"])
            self.assertGreater(safe["depth"], 0)

            buggy = model["buggy"]
            self.assertFalse(buggy["passed"])
            self.assertTrue(buggy["violated"])
            self.assertEqual(buggy["violated_invariant"], inv_name)
            trace = buggy["trace"]
            self.assertGreaterEqual(len(trace), 3)
            self.assertEqual(trace[0]["num"], 1)
            self.assertEqual(trace[0]["action"], "Init")
            self.assertEqual(trace[0]["diff"], [])

            for idx in range(1, len(trace)):
                step = trace[idx]
                prev = trace[idx - 1]
                self.assertEqual(step["num"], idx + 1)
                self.assertIsInstance(step["action"], str)
                self.assertTrue(step["action"])
                self.assertGreater(len(step["diff"]), 0)
                for change in step["diff"]:
                    var = change["var"]
                    self.assertEqual(change["before"], prev["vars"][var])
                    self.assertEqual(change["after"], step["vars"][var])
                    self.assertNotEqual(change["before"], change["after"])

    def test_mini_dst_traces_match_live_replay(self) -> None:
        dst = self.bundle["mini_dst"]
        self.assertEqual(
            set(dst.keys()),
            {"no-current-term-commit", "stale-matched-idx", "healthy-reference"},
        )

        cases = [
            ("no-current-term-commit", "no-current-term-commit", 4, True),
            ("stale-matched-idx", "stale-matched-idx", 56, True),
            ("healthy-reference", "none", 4, False),
        ]
        for key, bug, seed, expect_violated in cases:
            stored = dst[key]
            self.assertEqual(stored["bug"], bug)
            self.assertEqual(stored["seed"], seed)
            self.assertEqual(stored["violated"], expect_violated)
            if expect_violated:
                self.assertEqual(stored["violation_type"], "StateMachineSafety")

            live = mini_dst.export_trace(bug=bug, seed=seed, ticks=2500)
            for field in (
                "meta",
                "seed",
                "bug",
                "violated",
                "violation_type",
                "violation_detail",
                "stats",
                "steps",
            ):
                self.assertEqual(stored[field], live[field])

    def test_live_tlc_verify_matches_bundle(self) -> None:
        all_ok, reports = run_tlc.verify_all(tla_dir=TLA_DIR)
        self.assertTrue(all_ok)
        self.assertEqual(len(reports), 4)

        by_cfg = {r["config"]: r["result"] for r in reports}
        self.assertEqual(
            by_cfg["TiKVHibernate.cfg"]["distinct_states"],
            self.bundle["tla"]["tikv-hibernate"]["safe"]["distinct_states"],
        )
        self.assertEqual(
            by_cfg["ParallelCommits.cfg"]["distinct_states"],
            self.bundle["tla"]["parallel-commits"]["safe"]["distinct_states"],
        )
        self.assertEqual(
            len(by_cfg["TiKVHibernateBuggy.cfg"]["states"]),
            len(self.bundle["tla"]["tikv-hibernate"]["buggy"]["trace"]),
        )
        self.assertEqual(
            len(by_cfg["ParallelCommitsBuggy.cfg"]["states"]),
            len(self.bundle["tla"]["parallel-commits"]["buggy"]["trace"]),
        )


if __name__ == "__main__":
    unittest.main()
