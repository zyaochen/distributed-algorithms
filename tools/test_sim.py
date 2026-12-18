"""Unit tests asserting invariants across all 18 simulations in tools/sim.py."""

import unittest

from tools import sim


class TestSim(unittest.TestCase):
    def test_all_23_subcommands_run_deterministically(self):
        self.assertEqual(len(sim.SIMS), 23)
        for name, spec in sim.SIMS.items():
            r1 = spec.fn(42)
            r2 = spec.fn(42)
            self.assertEqual(r1, r2, f"sim {name} is non-deterministic")

    def test_core_invariants(self):
        self.assertTrue(sim.sim_lamport(42)["vc_concurrent_A_and_C2"])
        self.assertEqual(sim.sim_paxos(42)["dueling_accepted_count"], 0)
        raft = sim.sim_raft(42)
        self.assertTrue(raft["figure8"]["naive_rule_violates_safety"])
        self.assertTrue(raft["figure8"]["raft_rule_prevents_overwrite"])
        self.assertEqual(raft["prevote"]["term_with_prevote"], 1)
        mr = sim.sim_multi_raft(42)
        self.assertEqual(mr["node_coalesced_1000_nodes_msgs_per_sec"], 9_990_000)
        self.assertLess(
            mr["combined_5pct_coalesced_100_nodes_msgs_per_sec"],
            mr["node_coalesced_msgs_per_sec"],
        )
        self.assertLess(
            mr["combined_5pct_coalesced_1000_nodes_msgs_per_sec"],
            mr["hibernated_5pct_msgs_per_sec"],
        )
        self.assertTrue(sim.sim_merkle(42)["exact_match"])
        self.assertEqual(sim.sim_crdt(42)["unique_final_states"], 1)
        self.assertTrue(sim.sim_lease(42)["stale_client1_with_fencing_rejected"])
        self.assertTrue(sim.sim_snapshot(42)["conservation_holds"])
        self.assertTrue(sim.sim_dst(42)["deterministic_replay_identical"])
        for row in sim.sim_bft(42)["bft_bounds"]:
            self.assertEqual(row["guaranteed_honest_witnesses"], 1)

        zd = sim.sim_zero_disk(42)
        self.assertLess(
            zd["zero_disk_flush_tradeoffs"][-1]["monthly_total_s3_usd"],
            zd["classic_3az_total_usd"],
        )
        rdma = sim.sim_rdma_consensus(42)
        self.assertLess(
            rdma["rdma_one_sided_mu"]["p99_us"], rdma["tcp_rpc_raft"]["p50_us"]
        )
        sched = sim.sim_scheduling(42)
        self.assertLess(
            sched["placement_tail_200_machines_2000_tasks"]["power_of_two_d2"][
                "max_queue_depth"
            ],
            sched["placement_tail_200_machines_2000_tasks"]["random_d1"][
                "max_queue_depth"
            ],
        )
        self.assertEqual(
            sched["multi_az_3replica_500_trials"]["az_constrained_collision_pct"], 0.0
        )
        meta = sim.sim_metastable(42)
        self.assertTrue(
            meta["without_protection_retry_storm"]["trapped_in_metastable_state"]
        )
        self.assertFalse(
            meta["with_adaptive_limit_and_retry_budget"]["trapped_in_metastable_state"]
        )
        ai = sim.sim_ai_cluster(42)
        self.assertGreater(
            ai["prefix_cache_routing_16_workers"]["prefix_affinity_hit_rate_pct"],
            ai["prefix_cache_routing_16_workers"]["round_robin_hit_rate_pct"],
        )


if __name__ == "__main__":
    unittest.main()
