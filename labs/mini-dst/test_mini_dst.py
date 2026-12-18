"""Comprehensive deterministic tests for Mini-DST Raft simulator."""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import mini_dst


class TestMiniDST(unittest.TestCase):
    def test_healthy_mode_120_seeds_zero_violations_and_high_progress(self) -> None:
        total_commits = 0
        total_elections = 0
        total_partitions = 0
        for seed in range(120):
            res = mini_dst.run_simulation(seed=seed, ticks=2500, bug="none")
            self.assertFalse(
                res.violated,
                f"Healthy mode violated {res.violation_type} on seed={seed}: "
                f"{res.violation_detail}",
            )
            total_commits += res.stats["committed_count"]
            total_elections += res.stats["elections"]
            total_partitions += res.stats["partitions"]
        self.assertGreater(total_commits, 500)
        self.assertGreater(total_elections, 120)
        self.assertGreater(total_partitions, 120)

    def test_hunt_no_current_term_commit_catches_figure8(self) -> None:
        report = mini_dst.hunt(bug="no-current-term-commit", seeds=150, ticks=2500)
        self.assertTrue(report["found"])
        self.assertEqual(report["violation_type"], "StateMachineSafety")
        self.assertIsNotNone(report["seed"])
        detail = report["violation_detail"]
        self.assertIn("conflict_index", detail)
        # Same seed must pass cleanly with all safety guards enabled.
        healthy = mini_dst.run_simulation(seed=report["seed"], ticks=2500, bug="none")
        self.assertFalse(healthy.violated)

    def test_hunt_stale_matched_idx_catches_keeper_style_bug(self) -> None:
        report = mini_dst.hunt(bug="stale-matched-idx", seeds=150, ticks=2500)
        self.assertTrue(report["found"])
        self.assertEqual(report["violation_type"], "StateMachineSafety")
        self.assertIsNotNone(report["seed"])
        detail = report["violation_detail"]
        self.assertIn("conflict_index", detail)
        # Same seed must pass cleanly when match_index is reset on election.
        healthy = mini_dst.run_simulation(seed=report["seed"], ticks=2500, bug="none")
        self.assertFalse(healthy.violated)

    def test_no_prevote_causes_term_inflation_over_healthy(self) -> None:
        inflated = 0
        total_stepdowns = 0
        for seed in range(10):
            base = mini_dst.run_simulation(seed=seed, ticks=2500, bug="none")
            buggy = mini_dst.run_simulation(seed=seed, ticks=2500, bug="no-prevote")
            self.assertFalse(base.violated)
            self.assertFalse(buggy.violated)
            if buggy.stats["max_term"] > base.stats["max_term"]:
                inflated += 1
            total_stepdowns += buggy.stats["unnecessary_stepdowns"]
        self.assertGreaterEqual(inflated, 8)
        self.assertGreater(total_stepdowns, 0)

    def test_deterministic_replay_byte_identical_trace(self) -> None:
        res1 = mini_dst.run_simulation(
            seed=4, ticks=2500, bug="no-current-term-commit", record_trace=True
        )
        res2 = mini_dst.run_simulation(
            seed=4, ticks=2500, bug="no-current-term-commit", record_trace=True
        )
        self.assertEqual(res1.timeline, res2.timeline)
        self.assertEqual(res1.stats, res2.stats)
        self.assertEqual(res1.committed_history, res2.committed_history)
        self.assertEqual(res1.violation_detail, res2.violation_detail)

        with tempfile.TemporaryDirectory() as tmp:
            p1 = Path(tmp) / "trace1.json"
            p2 = Path(tmp) / "trace2.json"
            mini_dst.export_trace(
                bug="no-current-term-commit", seed=4, ticks=2500, out_path=str(p1)
            )
            mini_dst.export_trace(
                bug="no-current-term-commit", seed=4, ticks=2500, out_path=str(p2)
            )
            raw1 = p1.read_bytes()
            raw2 = p2.read_bytes()
            self.assertEqual(raw1, raw2)
            parsed = json.loads(raw1.decode("utf-8"))
            self.assertTrue(parsed["violated"])
            self.assertEqual(parsed["bug"], "no-current-term-commit")
            self.assertIn("meta", parsed)
            self.assertGreater(len(parsed["steps"]), 5)
            sample = parsed["steps"][-1]
            for key in (
                "tick",
                "event",
                "partition",
                "nodes",
                "committed_history",
                "recent_messages",
            ):
                self.assertIn(key, sample)

    def test_cli_subcommands(self) -> None:
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc_ok = mini_dst.main(
                ["run", "--seed", "42", "--ticks", "1000", "--bug", "none", "--json"]
            )
        self.assertEqual(rc_ok, 0)
        summary = json.loads(buf.getvalue())
        self.assertFalse(summary["violated"])

        buf_bug = io.StringIO()
        with redirect_stdout(buf_bug):
            rc_bug = mini_dst.main(
                [
                    "run",
                    "--seed",
                    "4",
                    "--ticks",
                    "2500",
                    "--bug",
                    "no-current-term-commit",
                ]
            )
        self.assertEqual(rc_bug, 1)
        self.assertIn("VIOLATED", buf_bug.getvalue())

        buf_hunt = io.StringIO()
        with redirect_stdout(buf_hunt):
            rc_hunt = mini_dst.main(
                [
                    "hunt",
                    "--bug",
                    "no-current-term-commit",
                    "--seeds",
                    "20",
                    "--json",
                ]
            )
        self.assertEqual(rc_hunt, 0)
        hunt_data = json.loads(buf_hunt.getvalue())
        self.assertTrue(hunt_data["found"])


if __name__ == "__main__":
    unittest.main()
