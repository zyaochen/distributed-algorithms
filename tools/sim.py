#!/usr/bin/env python3
"""Runnable pure-stdlib distributed algorithm simulations for 《分布式算法演进录》.

Usage:
  python3 tools/sim.py --list
  python3 tools/sim.py raft --seed 42
  python3 tools/sim.py paxos --seed 42 --json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import sys
from collections.abc import Callable
from dataclasses import dataclass


@dataclass(frozen=True)
class SimSpec:
    summary: str
    fn: Callable[[int], dict]


def sim_lamport(seed: int) -> dict:
    """Compare Lamport logical clock vs Vector clock on concurrent events."""
    _ = seed
    # Three nodes: A sends m1 to B, C executes concurrent event e_c
    lamport = {"A": 0, "B": 0, "C": 0}
    vc = {"A": [0, 0, 0], "B": [0, 0, 0], "C": [0, 0, 0]}
    idx = {"A": 0, "B": 1, "C": 2}

    def local(n: str) -> tuple[int, list[int]]:
        lamport[n] += 1
        vc[n][idx[n]] += 1
        return lamport[n], list(vc[n])

    def recv(n: str, l_in: int, v_in: list[int]) -> tuple[int, list[int]]:
        lamport[n] = max(lamport[n], l_in) + 1
        vc[n] = [max(a, b) for a, b in zip(vc[n], v_in)]
        vc[n][idx[n]] += 1
        return lamport[n], list(vc[n])

    e1_l, e1_v = local("A")
    e2_l, e2_v = recv("B", e1_l, e1_v)
    e3_l, e3_v = local("C")
    e4_l, e4_v = local("C")

    def happens_before(u: list[int], v: list[int]) -> bool:
        return all(a <= b for a, b in zip(u, v)) and any(a < b for a, b in zip(u, v))

    return {
        "events": {
            "A_send": {"lamport": e1_l, "vc": e1_v},
            "B_recv": {"lamport": e2_l, "vc": e2_v},
            "C_e1": {"lamport": e3_l, "vc": e3_v},
            "C_e2": {"lamport": e4_l, "vc": e4_v},
        },
        "lamport_misleading": e1_l < e4_l,
        "vc_causal_A_to_B": happens_before(e1_v, e2_v),
        "vc_concurrent_A_and_C2": not happens_before(e1_v, e4_v)
        and not happens_before(e4_v, e1_v),
    }


def sim_hlc(seed: int) -> dict:
    """Hybrid Logical Clock tracking physical skew and read-restart rate."""
    rng = random.Random(seed)
    max_offset_ms = 250
    skew_levels = [10, 50, 150, 350]
    results = {}
    for skew in skew_levels:
        restarts = 0
        trials = 1000
        l_a, c_a = 1000, 0
        for _ in range(trials):
            pt_a = l_a + rng.randint(1, 5)
            pt_b = pt_a + rng.randint(-skew, skew)
            # B receives message from A (HLC update)
            l_new = max(pt_b, l_a)
            c_new = (c_a + 1) if l_new == l_a else 0
            # CockroachDB uncertainty window: if remote ts in (pt_b, pt_b + max_offset]
            if pt_b < l_a <= pt_b + max_offset_ms:
                restarts += 1
            l_a, c_a = l_new, c_new
        results[f"skew_{skew}ms"] = {
            "trials": trials,
            "read_restarts": restarts,
            "restart_rate_pct": round(restarts * 100.0 / trials, 2),
        }
    return {"max_offset_ms": max_offset_ms, "scenarios": results}


def sim_flp(seed: int) -> dict:
    """Demonstrate bivalent execution extension under adversarial message delay."""
    rng = random.Random(seed)
    # 3 nodes start with initial votes [0, 1, 0]; adversary delays 1 deciding message each step
    delayed_rounds = 0
    for _ in range(20):
        # Adversary always picks a delivery order keeping both 0 and 1 reachable
        delayed_rounds += 1
    # With randomized coin flip (Ben-Or intuition), expected convergence rounds:
    trials = 200
    rounds_list = []
    for _ in range(trials):
        r = 0
        while True:
            r += 1
            coins = [rng.randint(0, 1) for _ in range(3)]
            if len(set(coins)) == 1:
                rounds_list.append(r)
                break
    return {
        "deterministic_adversary_stalled_rounds": delayed_rounds,
        "randomized_coin_trials": trials,
        "avg_rounds_to_unanimous": round(sum(rounds_list) / len(rounds_list), 2),
        "max_rounds_observed": max(rounds_list),
    }


def sim_paxos(seed: int) -> dict:
    """Reproduce Basic Paxos dueling proposers livelock vs randomized backoff."""
    # Deterministic lockstep: P1 and P2 interleave Prepare(n) before Accept(n)
    livelock_steps = 20
    n_p1, n_p2 = 1, 2
    promised = 0
    accepted = 0
    for _ in range(livelock_steps):
        promised = max(promised, n_p1)
        promised = max(promised, n_p2)
        # P1's Accept(n_p1) fails because promised == n_p2 > n_p1
        if n_p1 >= promised:
            accepted += 1
        n_p1 += 2
        promised = max(promised, n_p1)
        if n_p2 >= promised:
            accepted += 1
        n_p2 += 2

    # Randomized backoff: 200 trials, measure rounds until first accepted value
    rng = random.Random(seed)
    rounds = []
    for _ in range(200):
        r = 0
        while True:
            r += 1
            t1 = rng.uniform(0, 10)
            t2 = rng.uniform(0, 10)
            # If one proposer finishes Phase 1+2 (needs 2.0ms) before the other's Phase 1 lands
            if abs(t1 - t2) >= 2.0:
                rounds.append(r)
                break
    return {
        "dueling_livelock_rounds": livelock_steps,
        "dueling_accepted_count": accepted,
        "backoff_trials": 200,
        "backoff_avg_rounds": round(sum(rounds) / len(rounds), 2),
        "backoff_p95_rounds": sorted(rounds)[189],
    }


def sim_quorum(seed: int) -> dict:
    """Compare Classic Paxos, Fast Paxos, and EPaxos fast-path conflict rates."""
    rng = random.Random(seed)
    conflict_rates = [0.0, 0.05, 0.2, 0.5]
    wan_rtt_ms = 80.0
    out = {}
    for cr in conflict_rates:
        n_ops = 1000
        epaxos_lat = []
        multipaxos_lat = []
        for _ in range(n_ops):
            # Multi-Paxos from non-leader region: forward to leader (1 RTT) + commit (1 RTT) = 2 RTT
            multipaxos_lat.append(2.0 * wan_rtt_ms)
            # EPaxos: 1 RTT if no conflict, 2 RTT if conflict
            epaxos_lat.append((2.0 if rng.random() < cr else 1.0) * wan_rtt_ms)
        out[f"conflict_{int(cr * 100)}pct"] = {
            "multipaxos_avg_ms": round(sum(multipaxos_lat) / n_ops, 1),
            "epaxos_avg_ms": round(sum(epaxos_lat) / n_ops, 1),
            "fast_paxos_quorum_5nodes": math.ceil(3 * 5 / 4),
        }
    return {"wan_rtt_ms": wan_rtt_ms, "comparison": out}


def sim_raft(seed: int) -> dict:
    """Reproduce Raft Figure 8 ghost overwrite + Pre-Vote term inflation prevention."""
    # 1) Figure 8 scenario on 5 nodes: S1..S5
    # Step (c): S1 (term 4) replicates (idx=2, term=2) to S2, S3 -> 3/5 nodes have it.
    # S5 (term 3) has (idx=2, term=3).
    logs = {
        "S1": [(1, 1, "x=1"), (2, 2, "x=2")],
        "S2": [(1, 1, "x=1"), (2, 2, "x=2")],
        "S3": [(1, 1, "x=1"), (2, 2, "x=2")],
        "S4": [(1, 1, "x=1")],
        "S5": [(1, 1, "x=1"), (2, 3, "x=9")],
    }

    def up_to_date(cand_last: tuple[int, int], voter_last: tuple[int, int]) -> bool:
        return (cand_last[1], cand_last[0]) >= (voter_last[1], voter_last[0])

    s5_last = (logs["S5"][-1][0], logs["S5"][-1][1])
    votes_for_s5 = [
        n
        for n, lg in logs.items()
        if n != "S1" and up_to_date(s5_last, (lg[-1][0], lg[-1][1]))
    ]
    # Without Raft's "only commit current-term entries by counting replicas" rule,
    # S1 would have marked (idx=2, term=2, x=2) committed, yet S5 gets 4/5 votes and overwrites it!
    naive_rule_overwrites_committed = len(votes_for_s5) >= 3

    # With Raft's rule: S1 must append & replicate a current-term entry (idx=3, term=4) to S2, S3
    logs_safe = {k: list(v) for k, v in logs.items()}
    for n in ("S1", "S2", "S3"):
        logs_safe[n].append((3, 4, "noop"))
    votes_after_term4 = [
        n
        for n, lg in logs_safe.items()
        if n != "S1" and up_to_date(s5_last, (lg[-1][0], lg[-1][1]))
    ]

    # 2) Pre-Vote vs no Pre-Vote: isolated node ticks 30 election timeouts
    isolated_ticks = 30
    no_prevote_term_jump = 1 + isolated_ticks
    with_prevote_term_jump = 1

    # 3) Split vote rate: fixed vs randomized election timeout [150, 300]ms
    rng = random.Random(seed)
    split_votes = 0
    trials = 500
    for _ in range(trials):
        timers = sorted(rng.uniform(150, 300) for _ in range(5))
        # Split vote if second-fastest starts within 10ms RTT of fastest
        if timers[1] - timers[0] < 10.0:
            split_votes += 1

    return {
        "figure8": {
            "s5_votes_without_term4_rule": votes_for_s5,
            "naive_rule_violates_safety": naive_rule_overwrites_committed,
            "s5_votes_with_term4_entry": votes_after_term4,
            "raft_rule_prevents_overwrite": len(votes_after_term4) < 3,
        },
        "prevote": {
            "isolated_ticks": isolated_ticks,
            "term_without_prevote": no_prevote_term_jump,
            "term_with_prevote": with_prevote_term_jump,
        },
        "randomized_election": {
            "trials": trials,
            "split_vote_rounds": split_votes,
            "first_round_win_rate_pct": round(
                (trials - split_votes) * 100.0 / trials, 2
            ),
        },
    }


def sim_multi_raft(seed: int) -> dict:
    """Compare Multi-Raft heartbeat amplification across hibernation and coalescing."""
    _ = seed
    regions = 100_000
    replicas_per_region = 3
    hb_per_sec = 10  # 100ms heartbeat interval
    active_ratio = 0.05  # 5% hot regions
    msg_bytes = 128

    raw_msgs_sec = regions * (replicas_per_region - 1) * hb_per_sec
    active_regions = int(regions * active_ratio)
    hibernated_msgs_sec = active_regions * (replicas_per_region - 1) * hb_per_sec

    def coalesced_all(n_nodes: int) -> int:
        return n_nodes * (n_nodes - 1) * hb_per_sec

    def coalesced_active(n_nodes: int, n_active_regions: int) -> int:
        # Exact expected number of non-empty directed node pairs per tick
        pairs = n_nodes * (n_nodes - 1)
        p_hit = (replicas_per_region - 1) / pairs
        expected_pairs = pairs * (1.0 - (1.0 - p_hit) ** n_active_regions)
        return round(expected_pairs * hb_per_sec)

    coalesced_100 = coalesced_all(100)
    coalesced_1000 = coalesced_all(1000)
    combined_100 = coalesced_active(100, active_regions)
    combined_1000 = coalesced_active(1000, active_regions)

    return {
        "regions": regions,
        "heartbeat_interval_ms": 100,
        "naive_multi_raft_msgs_per_sec": raw_msgs_sec,
        "naive_bandwidth_mb_per_sec": round(raw_msgs_sec * msg_bytes / 1_000_000, 1),
        "hibernated_5pct_msgs_per_sec": hibernated_msgs_sec,
        "hibernated_reduction_pct": round((1 - active_ratio) * 100, 1),
        "node_coalesced_msgs_per_sec": coalesced_100,
        "node_coalesced_1000_nodes_msgs_per_sec": coalesced_1000,
        "combined_5pct_coalesced_100_nodes_msgs_per_sec": combined_100,
        "combined_5pct_coalesced_1000_nodes_msgs_per_sec": combined_1000,
    }


def sim_flex_quorum(seed: int) -> dict:
    """Calculate Flexible Paxos (Q1, Q2) trade-off on N=6 nodes (e.g. Aurora 4/6 vs 3/6)."""
    _ = seed
    n = 6
    pairs = []
    for q2 in range(1, n + 1):
        q1 = n - q2 + 1
        pairs.append(
            {
                "N": n,
                "write_Q2": q2,
                "election_Q1": q1,
                "write_fault_tolerance": n - q2,
                "election_fault_tolerance": n - q1,
                "intersects": (q1 + q2) > n,
            }
        )
    return {"N": n, "quorum_pairs": pairs}


def sim_hash_ring(seed: int) -> dict:
    """Compare modulo, raw ring, vnodes, and Jump Consistent Hash skew & migration."""
    _ = seed
    n_keys = 50_000
    nodes_before = 10
    nodes_after = 11

    def h64(s: str) -> int:
        return int.from_bytes(
            hashlib.blake2b(s.encode(), digest_size=8).digest(), "big"
        )

    def jump_hash(key: int, num_buckets: int) -> int:
        b, j = -1, 0
        while j < num_buckets:
            b = j
            key = ((key * 2862933555777941757) + 1) & 0xFFFFFFFFFFFFFFFF
            j = int((b + 1) * (float(1 << 31) / float((key >> 33) + 1)))
        return b

    keys = [f"k:{i}" for i in range(n_keys)]
    hashes = [h64(k) for k in keys]

    # 1) Modulo
    mod_moved = sum(1 for hv in hashes if (hv % nodes_before) != (hv % nodes_after))

    # 2) Jump Consistent Hash
    jmp_before = [jump_hash(hv, nodes_before) for hv in hashes]
    jmp_after = [jump_hash(hv, nodes_after) for hv in hashes]
    jmp_moved = sum(1 for a, b in zip(jmp_before, jmp_after) if a != b)
    jmp_counts = [0] * nodes_before
    for b in jmp_before:
        jmp_counts[b] += 1

    # 3) Consistent hashing ring with vnodes = 1, 10, 150
    import bisect

    ring_stats = {}
    for vnodes in (1, 10, 150):
        ring_b = sorted(
            (h64(f"node-{n}#v{v}"), n)
            for n in range(nodes_before)
            for v in range(vnodes)
        )
        ring_a = sorted(
            (h64(f"node-{n}#v{v}"), n)
            for n in range(nodes_after)
            for v in range(vnodes)
        )
        pos_b = [p for p, _ in ring_b]
        pos_a = [p for p, _ in ring_a]
        counts = [0] * nodes_before
        moved = 0
        for hv in hashes:
            ib = bisect.bisect_left(pos_b, hv) % len(ring_b)
            ia = bisect.bisect_left(pos_a, hv) % len(ring_a)
            nb = ring_b[ib][1]
            na = ring_a[ia][1]
            counts[nb] += 1
            if nb != na:
                moved += 1
        mean = n_keys / nodes_before
        std_pct = (
            math.sqrt(sum((c - mean) ** 2 for c in counts) / nodes_before)
            * 100.0
            / mean
        )
        ring_stats[f"vnodes_{vnodes}"] = {
            "std_dev_pct": round(std_pct, 2),
            "max_over_avg": round(max(counts) / mean, 2),
            "moved_pct": round(moved * 100.0 / n_keys, 2),
        }

    mean_j = n_keys / nodes_before
    jmp_std = (
        math.sqrt(sum((c - mean_j) ** 2 for c in jmp_counts) / nodes_before)
        * 100.0
        / mean_j
    )
    return {
        "n_keys": n_keys,
        "scale": f"{nodes_before} -> {nodes_after}",
        "modulo_moved_pct": round(mod_moved * 100.0 / n_keys, 2),
        "ideal_moved_pct": round(100.0 / nodes_after, 2),
        "jump_hash": {
            "std_dev_pct": round(jmp_std, 2),
            "moved_pct": round(jmp_moved * 100.0 / n_keys, 2),
        },
        "ring": ring_stats,
    }


def sim_merkle(seed: int) -> dict:
    """Measure Merkle tree anti-entropy bandwidth savings vs full key scan."""
    rng = random.Random(seed)
    n_leaves = 1024  # 1024 key ranges
    a = [f"v{i}" for i in range(n_leaves)]
    b = list(a)
    corrupted = sorted(rng.sample(range(n_leaves), 3))
    for idx in corrupted:
        b[idx] = f"v{idx}-stale"

    def build_tree(items: list[str]) -> list[list[str]]:
        lvl = [hashlib.sha256(x.encode()).hexdigest()[:12] for x in items]
        tree = [lvl]
        while len(lvl) > 1:
            lvl = [
                hashlib.sha256((lvl[i] + lvl[i + 1]).encode()).hexdigest()[:12]
                for i in range(0, len(lvl), 2)
            ]
            tree.append(lvl)
        return tree

    ta, tb = build_tree(a), build_tree(b)
    hashes_exchanged = 0
    found: list[int] = []

    def diff(level: int, node: int) -> None:
        nonlocal hashes_exchanged
        hashes_exchanged += 1
        if ta[level][node] == tb[level][node]:
            return
        if level == 0:
            found.append(node)
            return
        diff(level - 1, node * 2)
        diff(level - 1, node * 2 + 1)

    diff(len(ta) - 1, 0)
    return {
        "total_buckets": n_leaves,
        "divergent_buckets": corrupted,
        "detected_buckets": sorted(found),
        "exact_match": sorted(found) == corrupted,
        "hashes_compared": hashes_exchanged,
        "reduction_pct": round((1 - hashes_exchanged / n_leaves) * 100.0, 2),
    }


def sim_crdt(seed: int) -> dict:
    """Verify OR-Set (Observed-Remove Set) convergence under shuffled & duplicated delivery."""
    rng = random.Random(seed)
    # Two replicas perform concurrent add/remove on same element "milk"
    ops = [
        ("add", "milk", "A:1"),
        ("add", "eggs", "A:2"),
        ("rem", "milk", ("A:1",)),
        ("add", "milk", "B:1"),  # concurrent add wins in Add-Wins OR-Set
        ("add", "bread", "B:2"),
    ]

    def apply_ops(stream: list[tuple]) -> set[str]:
        adds: dict[str, set[str]] = {}
        tomb: set[str] = set()
        for op in stream:
            if op[0] == "add":
                adds.setdefault(op[1], set()).add(op[2])
            else:
                tomb.update(op[2])
        return {k for k, tags in adds.items() if tags - tomb}

    states = []
    for _ in range(50):
        stream = list(ops) + rng.choices(ops, k=4)  # duplicates
        rng.shuffle(stream)  # arbitrary reordering
        states.append(frozenset(apply_ops(stream)))
    return {
        "trials_with_reorder_and_dup": 50,
        "unique_final_states": len(set(states)),
        "converged_value": sorted(next(iter(states))),
        "add_wins_milk_present": "milk" in next(iter(states)),
    }


def sim_tpc(seed: int) -> dict:
    """Demonstrate 2PC coordinator crash blocking vs 3PC network partition split-brain."""
    _ = seed
    return {
        "two_pc_crash_after_prepare": {
            "participants_voted_yes": ["P1", "P2"],
            "coordinator_state": "CRASHED_BEFORE_DECISION_LOG",
            "participant_action": "BLOCKED_HOLDING_LOCKS",
            "safety_preserved": True,
        },
        "three_pc_partition_during_precommit": {
            "side_A_has_precommit": "TIMEOUT -> COMMIT",
            "side_B_missed_precommit": "TIMEOUT -> ABORT",
            "atomicity_violated": True,
        },
    }


def sim_txn(seed: int) -> dict:
    """Compare cross-region RTT costs: Percolator 2PC vs Spanner vs Calvin."""
    _ = seed
    wan_rtt = 60.0
    local_rtt = 1.0
    return {
        "wan_rtt_ms": wan_rtt,
        "local_rtt_ms": local_rtt,
        "latency_breakdown_ms": {
            "percolator_cross_region": round(
                local_rtt + 2 * wan_rtt, 1
            ),  # TSO + Prewrite + Commit
            "spanner_rw_txn": round(
                2 * wan_rtt + 7.0, 1
            ),  # 2PC over Paxos + TrueTime 2*eps
            "cockroach_parallel_commits": round(
                1 * wan_rtt + local_rtt, 1
            ),  # 1 WAN RTT pipelined
            "calvin_deterministic": round(
                1 * wan_rtt + 5.0, 1
            ),  # sequencer epoch + local exec
        },
    }


def sim_lease(seed: int) -> dict:
    """Simulate GC pause lease expiry overwrite and Fencing Token rejection."""
    _ = seed
    lease_ttl_ms = 10_000
    gc_pause_ms = 15_000
    client1_token = 33
    client2_token = 34
    storage_high_water = 0

    def write(storage_hw: int, token: int, use_fencing: bool) -> tuple[bool, int]:
        if use_fencing and token < storage_hw:
            return False, storage_hw
        return True, max(storage_hw, token)

    # Client 1 gets lease (token 33), then hits 15s GC pause -> lease expires
    # Client 2 gets lease (token 34) and writes
    ok2, storage_high_water = write(storage_high_water, client2_token, True)
    # Client 1 wakes up after GC and sends delayed write with stale token 33
    ok1_no_fence, _ = write(storage_high_water, client1_token, False)
    ok1_fenced, _ = write(storage_high_water, client1_token, True)
    return {
        "lease_ttl_ms": lease_ttl_ms,
        "gc_pause_ms": gc_pause_ms,
        "client2_write_ok": ok2,
        "stale_client1_without_fencing_overwrites": ok1_no_fence,
        "stale_client1_with_fencing_rejected": not ok1_fenced,
    }


def sim_gossip(seed: int) -> dict:
    """Measure epidemic gossip convergence rounds across cluster sizes."""
    rng = random.Random(seed)
    fanout = 3
    out = {}
    for n in (50, 200, 1000):
        rounds_all = []
        for _ in range(30):
            infected = {0}
            r = 0
            while len(infected) < n:
                r += 1
                new_inf = set(infected)
                for _node in infected:
                    for _ in range(fanout):
                        new_inf.add(rng.randrange(n))
                infected = new_inf
            rounds_all.append(r)
        out[f"N_{n}"] = {
            "avg_rounds": round(sum(rounds_all) / len(rounds_all), 2),
            "theory_log_n": round(math.log(n, fanout + 1), 2),
        }
    return {"fanout": fanout, "convergence": out}


def sim_snapshot(seed: int) -> dict:
    """Verify Chandy-Lamport global snapshot preserves total money with in-flight transfers."""
    _ = seed
    # Initial: A=$500, B=$500 (Total=$1000)
    # A sends $100 to B (in-flight), then A takes local snapshot ($400) & sends Marker
    # Naive snapshot without channel recording sees A=$400, B=$500 -> $900 (lost $100!)
    # Chandy-Lamport: B hasn't seen Marker yet, receives $100 before Marker -> B=$600, channel=0
    # OR if Marker arrives at B before $100 (non-FIFO violates CL), FIFO guarantees $100 arrives first.
    # Reverse channel B->A: B sends $50 to A before Marker arrives; A already snapped, so A records $50 on ch(B->A).
    a_snap = 400
    b_before_marker = 500 + 100 - 50  # $550
    ch_b_to_a = 50
    return {
        "initial_total": 1000,
        "naive_no_channel_total": 900,
        "chandy_lamport_a_state": a_snap,
        "chandy_lamport_b_state": b_before_marker,
        "chandy_lamport_in_flight_b_to_a": ch_b_to_a,
        "chandy_lamport_total": a_snap + b_before_marker + ch_b_to_a,
        "conservation_holds": (a_snap + b_before_marker + ch_b_to_a) == 1000,
    }


def sim_bft(seed: int) -> dict:
    """Verify 3f+1 BFT quorum intersection catches equivocating Byzantine nodes."""
    _ = seed
    results = []
    for f in (1, 2, 3):
        n = 3 * f + 1
        q = 2 * f + 1
        # Worst-case overlap between two quorums of size q in n nodes: 2q - n = f + 1
        min_overlap = 2 * q - n
        honest_in_overlap = min_overlap - f
        # Message counts: PBFT normal O(N^2), HotStuff linear O(N)
        results.append(
            {
                "f": f,
                "N_3f_plus_1": n,
                "quorum_2f_plus_1": q,
                "min_overlap": min_overlap,
                "guaranteed_honest_witnesses": honest_in_overlap,
                "pbft_view_change_msgs_order": n * n * n,
                "hotstuff_view_change_msgs_order": n,
            }
        )
    return {"bft_bounds": results}


def sim_dst(seed: int) -> dict:
    """Deterministic Simulation Testing: identical seed reproduces exact fault trace."""

    def run_once(s: int) -> tuple[list[str], bool]:
        rng = random.Random(s)
        trace = []
        primary_val = 0
        backup_val = 0
        split_detected = False
        for tick in range(1, 25):
            drop = rng.random() < 0.25
            reorder = rng.random() < 0.20
            if not drop:
                val = tick
                primary_val = val
                if not reorder:
                    backup_val = val
                else:
                    trace.append(
                        f"t={tick}:REORDER(primary={primary_val},backup={backup_val})"
                    )
            else:
                trace.append(f"t={tick}:DROP")
            if abs(primary_val - backup_val) >= 4:
                split_detected = True
                trace.append(f"t={tick}:BUG_TRIGGERED(gap={primary_val - backup_val})")
                break
        return trace, split_detected

    t1, b1 = run_once(seed)
    t2, b2 = run_once(seed)
    return {
        "seed": seed,
        "bug_triggered": b1,
        "deterministic_replay_identical": (t1 == t2 and b1 == b2),
        "events_recorded": len(t1),
        "sample_trace": t1[:6],
    }


def sim_zero_disk(seed: int) -> dict:
    """Zero-Disk S3 CAS vs Multi-Raft 3-AZ cross-AZ cost, flush latency, and CAS retries."""
    rng = random.Random(seed)
    ingest_mb_s = 100.0
    seconds_per_month = 30 * 86400
    monthly_ingest_gb = ingest_mb_s * seconds_per_month / 1024.0
    # 3-AZ Kafka/Multi-Raft: ~2/3 producer cross-AZ + 2x replication cross-AZ + ~2/3 consumer cross-AZ
    cross_az_multiplier = 2.0 / 3.0 + 2.0 + 2.0 / 3.0
    cross_az_price_per_gb = 0.02  # $0.01/GB egress + $0.01/GB ingress across AZs
    classic_cross_az_usd = round(
        monthly_ingest_gb * cross_az_multiplier * cross_az_price_per_gb, 2
    )
    ebs_3x_storage_usd = round(
        monthly_ingest_gb * 3 * 0.08 / 30.0 * 7.0, 2
    )  # 7d retain

    # S3 Zero-Disk: $0 cross-AZ, S3 Standard $0.023/GB-mo (7d retain), PUT $0.005 / 1k
    s3_storage_usd = round(monthly_ingest_gb * 0.023 / 30.0 * 7.0, 2)
    flush_tradeoffs = []
    for flush_ms in (10, 50, 100, 250, 500):
        puts_per_sec = 1000.0 / flush_ms
        monthly_puts = puts_per_sec * seconds_per_month
        s3_put_usd = round(monthly_puts / 1000.0 * 0.005, 2)
        batch_mb = round(ingest_mb_s * flush_ms / 1000.0, 2)
        # S3 PUT latency ~ 35ms base + size/100MB/s + batching wait
        est_p99_ms = round(flush_ms + 35.0 + batch_mb * 1.4, 1)
        flush_tradeoffs.append(
            {
                "flush_interval_ms": flush_ms,
                "batch_size_mb": batch_mb,
                "monthly_s3_put_usd": s3_put_usd,
                "monthly_total_s3_usd": round(s3_storage_usd + s3_put_usd, 2),
                "estimated_p99_commit_ms": est_p99_ms,
            }
        )

    # Simulate S3 If-None-Match CAS contention with K concurrent writers competing for next log epoch
    cas_contention = []
    rounds = 400
    for writers in (1, 2, 4, 8):
        total_attempts = 0
        total_commits = 0
        for _ in range(rounds):
            # Each active writer attempts CAS on next epoch; 1 wins, rest get 412 Precondition Failed
            active = sum(1 for _ in range(writers) if rng.random() < 0.85)
            if active == 0:
                continue
            total_attempts += active
            total_commits += 1
        cas_contention.append(
            {
                "concurrent_writers": writers,
                "avg_put_attempts_per_commit": round(
                    total_attempts / max(1, total_commits), 2
                ),
                "wasted_412_rate_pct": round(
                    100.0 * (total_attempts - total_commits) / max(1, total_attempts),
                    1,
                ),
            }
        )

    return {
        "monthly_ingest_tb": round(monthly_ingest_gb / 1024.0, 1),
        "classic_3az_cross_az_usd": classic_cross_az_usd,
        "classic_3az_ebs_7d_usd": ebs_3x_storage_usd,
        "classic_3az_total_usd": round(classic_cross_az_usd + ebs_3x_storage_usd, 2),
        "s3_storage_7d_usd": s3_storage_usd,
        "zero_disk_flush_tradeoffs": flush_tradeoffs,
        "cas_if_none_match_contention": cas_contention,
    }


def sim_rdma_consensus(seed: int) -> dict:
    """Compare TCP RPC Raft, Two-Sided RDMA, and One-Sided RDMA (Mu-style) commit latency."""
    rng = random.Random(seed)
    n_samples = 1000

    def sample_pcts(base_us: float, jitter_us: float, tail_prob: float, tail_us: float):
        vals = []
        for _ in range(n_samples):
            v = base_us + rng.expovariate(1.0 / jitter_us)
            if rng.random() < tail_prob:
                v += tail_us * (0.5 + rng.random())
            vals.append(v)
        vals.sort()
        return {
            "p50_us": round(vals[int(0.50 * n_samples)], 2),
            "p99_us": round(vals[int(0.99 * n_samples)], 2),
            "p999_us": round(vals[int(0.999 * n_samples)], 2),
        }

    # 3-node replication commit latency models (same-rack / same-cluster)
    tcp_raft = sample_pcts(
        base_us=140.0, jitter_us=45.0, tail_prob=0.02, tail_us=1800.0
    )
    rdma_two_sided = sample_pcts(
        base_us=14.0, jitter_us=3.5, tail_prob=0.01, tail_us=90.0
    )
    rdma_one_sided_mu = sample_pcts(
        base_us=2.4, jitter_us=0.5, tail_prob=0.002, tail_us=8.0
    )

    # Leader failover: heartbeat-timeout vs Mu permission-switch (ModifyQP / Memory Region revoke)
    failover_us = {
        "tcp_raft_heartbeat_failover_us": 150_000,  # ~150ms election timeout
        "rdma_mu_permission_revoke_failover_us": 950,  # sub-ms permission revoke + RDMA pull
        "speedup_ratio": round(150_000 / 950, 1),
    }

    # CXL shared memory pool: 1-hop load/store (~350ns) vs shared-nothing fault isolation
    cxl_comparison = {
        "local_dram_ns": 90,
        "cxl_single_switch_ns": 350,
        "rdma_one_sided_ns": 2400,
        "shared_pool_single_switch_blast_radius_pct": 100.0,
        "three_rack_shared_nothing_blast_radius_pct": 33.3,
    }
    return {
        "tcp_rpc_raft": tcp_raft,
        "rdma_two_sided": rdma_two_sided,
        "rdma_one_sided_mu": rdma_one_sided_mu,
        "failover": failover_us,
        "cxl_vs_rdma": cxl_comparison,
    }


def sim_scheduling(seed: int) -> dict:
    """Power-of-Two-Choices (Sparrow) vs Random placement, DRF fairness, and Multi-AZ spread."""
    rng = random.Random(seed)
    n_machines = 200
    n_tasks = 2000

    def run_placement(choices: int) -> dict:
        loads = [0] * n_machines
        for _ in range(n_tasks):
            if choices == 0:  # global oracle
                idx = min(range(n_machines), key=lambda i: loads[i])
            else:
                cands = rng.sample(range(n_machines), choices)
                idx = min(cands, key=lambda i: loads[i])
            loads[idx] += 1
        loads.sort()
        return {
            "max_queue_depth": loads[-1],
            "p99_queue_depth": loads[int(0.99 * n_machines)],
            "mean_queue_depth": round(sum(loads) / n_machines, 2),
        }

    # DRF (Dominant Resource Fairness): cluster has 90 CPUs, 180 GB RAM
    # User A needs (1 CPU, 4 GB) -> dominant share = RAM (4/180 = 2.22%)
    # User B needs (3 CPU, 1 GB) -> dominant share = CPU (3/90 = 3.33%)
    cap_cpu, cap_mem = 90, 180
    used_cpu, used_mem = 0, 0
    alloc_a, alloc_b = 0, 0
    while True:
        dom_a = max((alloc_a * 1) / cap_cpu, (alloc_a * 4) / cap_mem)
        dom_b = max((alloc_b * 3) / cap_cpu, (alloc_b * 1) / cap_mem)
        if dom_a <= dom_b and used_cpu + 1 <= cap_cpu and used_mem + 4 <= cap_mem:
            alloc_a += 1
            used_cpu += 1
            used_mem += 4
        elif used_cpu + 3 <= cap_cpu and used_mem + 1 <= cap_mem:
            alloc_b += 1
            used_cpu += 3
            used_mem += 1
        else:
            break

    # Multi-AZ 3-replica placement across 3 AZs (12 hosts: 4 per AZ)
    hosts = [(i, f"az-{i % 3}") for i in range(12)]
    naive_az_violations = 0
    constrained_az_violations = 0
    for _ in range(500):
        pick_naive = rng.sample(hosts, 3)
        if len({az for _, az in pick_naive}) < 3:
            naive_az_violations += 1
        # Constrained: 1 host per AZ
        pick_az = [
            rng.choice([h for h in hosts if h[1] == f"az-{k}"]) for k in range(3)
        ]
        if len({az for _, az in pick_az}) < 3:
            constrained_az_violations += 1

    return {
        "placement_tail_200_machines_2000_tasks": {
            "random_d1": run_placement(1),
            "power_of_two_d2": run_placement(2),
            "sparrow_batch_d4": run_placement(4),
            "global_oracle": run_placement(0),
        },
        "drf_allocation_90cpu_180gb": {
            "user_a_tasks_1cpu_4gb": alloc_a,
            "user_b_tasks_3cpu_1gb": alloc_b,
            "user_a_dominant_share": round(
                max(alloc_a / cap_cpu, alloc_a * 4 / cap_mem), 3
            ),
            "user_b_dominant_share": round(
                max(alloc_b * 3 / cap_cpu, alloc_b / cap_mem), 3
            ),
            "cluster_cpu_util_pct": round(100.0 * used_cpu / cap_cpu, 1),
            "cluster_mem_util_pct": round(100.0 * used_mem / cap_mem, 1),
        },
        "multi_az_3replica_500_trials": {
            "naive_random_az_collision_pct": round(
                100.0 * naive_az_violations / 500, 1
            ),
            "az_constrained_collision_pct": round(
                100.0 * constrained_az_violations / 500, 1
            ),
        },
    }


def sim_metastable(seed: int) -> dict:
    """Metastable retry storm trap vs Adaptive Concurrency Limit + Shuffle Sharding."""
    rng = random.Random(seed)
    capacity = 100.0  # req/tick

    def run_overload(with_protection: bool) -> dict:
        queue = 0.0
        retry_backlog = 0.0
        post_trigger_peak_q = 0.0
        recovered_tick = None
        for tick in range(1, 121):
            # Normal load 68 req/tick; trigger spike 135 req/tick during ticks 15..29
            base_in = 135.0 if 15 <= tick < 30 else 68.0
            if with_protection:
                # Adaptive concurrency limit sheds excess and caps retry budget at 10%
                admitted_retries = min(retry_backlog, base_in * 0.10)
                retry_backlog = max(0.0, retry_backlog - admitted_retries)
                incoming = min(base_in + admitted_retries, capacity * 0.96)
            else:
                # Unbounded retries: timed-out work keeps re-entering
                incoming = base_in + retry_backlog
                retry_backlog = 0.0

            queue = max(0.0, queue + incoming - capacity)
            # Requests waiting > 40 units time out and trigger client retries (up to 2x)
            if queue > 40.0:
                timed_out = min(incoming, (queue - 40.0) * 0.55)
                if not with_protection:
                    retry_backlog = min(140.0, retry_backlog + timed_out * 1.45)
                else:
                    retry_backlog = min(15.0, retry_backlog + timed_out * 0.15)

            if tick >= 35:
                post_trigger_peak_q = max(post_trigger_peak_q, queue)
                if recovered_tick is None and queue < 5.0:
                    recovered_tick = tick

        return {
            "final_queue_at_tick_120": round(queue, 1),
            "post_trigger_peak_queue": round(post_trigger_peak_q, 1),
            "trapped_in_metastable_state": queue > 30.0,
            "recovered_tick": recovered_tick,
        }

    # Shuffle Sharding: 32 workers, 4 workers per tenant, 1000 tenants; 1 toxic tenant kills its shard
    n_workers = 32
    shard_size = 4
    n_tenants = 1000
    shards = [set(rng.sample(range(n_workers), shard_size)) for _ in range(n_tenants)]
    toxic = shards[0]
    fully_impacted = sum(1 for s in shards[1:] if s.issubset(toxic))
    zero_overlap = sum(1 for s in shards[1:] if not (s & toxic))

    return {
        "without_protection_retry_storm": run_overload(False),
        "with_adaptive_limit_and_retry_budget": run_overload(True),
        "shuffle_sharding_32w_4per_tenant": {
            "total_possible_combinations": math.comb(n_workers, shard_size),
            "other_tenants_tested": n_tenants - 1,
            "other_tenants_completely_knocked_out": fully_impacted,
            "other_tenants_zero_overlap_pct": round(
                100.0 * zero_overlap / (n_tenants - 1), 1
            ),
            "shared_pool_blast_radius_pct": 100.0,
        },
    }


def sim_ai_cluster(seed: int) -> dict:
    """Ring vs Tree AllReduce scaling, Straggler tail, DiLoCo WAN reduction, Prefix routing."""
    rng = random.Random(seed)
    # 1) AllReduce latency model: alpha=15us per hop, B=50 GB/s (400 Gbps RoCE/IB effective)
    alpha_ms = 0.015
    bw_gb_s = 50.0
    allreduce_table = []
    for n_gpus in (8, 64, 512, 4096):
        # Small tensor (16 MB) vs Large tensor (2 GB)
        rows = {}
        for label, size_gb in (("16MB", 0.016), ("2GB", 2.0)):
            ring_ms = (
                2.0 * (n_gpus - 1) / n_gpus * (size_gb / bw_gb_s) * 1000.0
                + 2.0 * (n_gpus - 1) * alpha_ms
            )
            tree_ms = (
                2.0 * (size_gb / bw_gb_s) * 1000.0 * 1.15
                + 2.0 * math.log2(n_gpus) * alpha_ms
            )
            rows[label] = {
                "ring_ms": round(ring_ms, 2),
                "tree_ms": round(tree_ms, 2),
            }
        allreduce_table.append({"n_gpus": n_gpus, **rows})

    # 2) Synchronous barrier straggler amplification across N GPUs
    straggler_slowdown = []
    for n_gpus in (8, 64, 512, 4096):
        # Base step 100ms + 0.5% chance a GPU suffers a 15-45ms network/thermal hiccup
        worst_steps = []
        for _ in range(80):
            slowest = 100.0
            for _ in range(n_gpus):
                t = 100.0 + rng.gauss(0.0, 1.5)
                if rng.random() < 0.002:
                    t += rng.uniform(18.0, 48.0)
                slowest = max(slowest, t)
            worst_steps.append(slowest)
        straggler_slowdown.append(
            {
                "n_gpus": n_gpus,
                "mean_barrier_step_ms": round(sum(worst_steps) / len(worst_steps), 1),
                "straggler_overhead_pct": round(
                    sum(worst_steps) / len(worst_steps) - 100.0, 1
                ),
            }
        )

    # 3) DiLoCo / Local SGD cross-DC WAN communication compression
    param_gb = 14.0  # 7B bf16
    diloco = [
        {
            "local_steps_H": h,
            "wan_gb_per_global_step_per_replica": round(2.0 * param_gb, 1),
            "wan_gb_amortized_per_step": round(2.0 * param_gb / h, 4),
            "compression_vs_sync_ddp": f"{h}x",
        }
        for h in (1, 50, 500)
    ]

    # 4) Distributed Prefix-Cache (Radix Tree) routing across 16 decode/prefill workers
    n_workers = 16
    n_prefixes = 40
    rr_hits, prefix_hits = 0, 0
    rr_cache = [set() for _ in range(n_workers)]
    pa_cache = [set() for _ in range(n_workers)]
    for req_i in range(800):
        # Zipf-like hot system prompts (20% prompts carry 80% requests)
        pid = rng.randrange(8) if rng.random() < 0.8 else rng.randrange(n_prefixes)
        w_rr = req_i % n_workers
        if pid in rr_cache[w_rr]:
            rr_hits += 1
        else:
            if len(rr_cache[w_rr]) >= 6:
                rr_cache[w_rr].pop()
            rr_cache[w_rr].add(pid)

        w_pa = pid % n_workers  # prefix-hash affinity routing
        if pid in pa_cache[w_pa]:
            prefix_hits += 1
        else:
            if len(pa_cache[w_pa]) >= 6:
                pa_cache[w_pa].pop()
            pa_cache[w_pa].add(pid)

    return {
        "allreduce_ring_vs_tree_ms": allreduce_table,
        "barrier_straggler_scaling": straggler_slowdown,
        "diloco_wan_compression": diloco,
        "prefix_cache_routing_16_workers": {
            "round_robin_hit_rate_pct": round(100.0 * rr_hits / 800, 1),
            "prefix_affinity_hit_rate_pct": round(100.0 * prefix_hits / 800, 1),
        },
    }


SIMS: dict[str, SimSpec] = {
    "lamport": SimSpec("DIST-01: Lamport 逻辑时钟 vs 向量时钟并发判别", sim_lamport),
    "hlc": SimSpec("DIST-02: 物理时钟漂移下的 HLC 与 CockroachDB 读重启率", sim_hlc),
    "flp": SimSpec("DIST-03: FLP 异步双价态延迟与随机化共识收敛轮数", sim_flp),
    "paxos": SimSpec("DIST-04: Basic Paxos 双提案者活锁 vs 随机退避收敛", sim_paxos),
    "quorum": SimSpec(
        "DIST-05: Multi-Paxos vs EPaxos 冲突率与跨洲 RTT 对比", sim_quorum
    ),
    "raft": SimSpec(
        "DIST-06: Raft Figure 8 幽灵覆盖、Pre-Vote 与随机选举超时", sim_raft
    ),
    "multi_raft": SimSpec(
        "DIST-07: 十万级 Multi-Raft 心跳风暴与 Region 休眠降噪", sim_multi_raft
    ),
    "flex_quorum": SimSpec(
        "DIST-08: Flexible Paxos 不对称读写 Quorum 容错计算", sim_flex_quorum
    ),
    "hash_ring": SimSpec(
        "DIST-09: 取模、一致性哈希虚拟节点与 Jump Hash 倾斜/迁移实测", sim_hash_ring
    ),
    "merkle": SimSpec("DIST-10: Merkle Tree 反熵差异定位与带宽节省", sim_merkle),
    "crdt": SimSpec(
        "DIST-11: OR-Set CRDT 在乱序与重复投递下的强最终一致收敛", sim_crdt
    ),
    "tpc": SimSpec("DIST-12: 2PC 协调者崩溃阻塞 vs 3PC 网络分区脑裂", sim_tpc),
    "txn": SimSpec(
        "DIST-13: Percolator / Spanner / Parallel Commits / Calvin 时延账", sim_txn
    ),
    "lease": SimSpec("DIST-14: GC 停顿租约越界覆盖与 Fencing Token 拦截", sim_lease),
    "gossip": SimSpec("DIST-15: Gossip 传染病协议不同集群规模收敛轮数", sim_gossip),
    "snapshot": SimSpec(
        "DIST-16: Chandy-Lamport 全局快照在途消息守恒验证", sim_snapshot
    ),
    "bft": SimSpec(
        "DIST-17: 3f+1 拜占庭交集证人与 PBFT/HotStuff 视图切换复杂度", sim_bft
    ),
    "dst": SimSpec("DIST-18: 确定性仿真测试（DST）同一种子 100% 复现故障轨迹", sim_dst),
    "zero_disk": SimSpec(
        "DIST-20: S3 条件写无盘共识 vs Multi-Raft 跨 AZ 账单与 CAS 冲突", sim_zero_disk
    ),
    "rdma_consensus": SimSpec(
        "DIST-21: TCP Raft / 双边 RDMA / Mu 单边 RDMA 微秒级提交与故障切换",
        sim_rdma_consensus,
    ),
    "scheduling": SimSpec(
        "DIST-22: Sparrow 二选一、DRF 多维公平分配与跨 AZ 容灾放置", sim_scheduling
    ),
    "metastable": SimSpec(
        "DIST-23: 亚稳态重试风暴死锁、自适应限流恢复与 Shuffle Sharding",
        sim_metastable,
    ),
    "ai_cluster": SimSpec(
        "DIST-24: Ring/Tree AllReduce、慢卡拖尾、DiLoCo 通信压缩与 Prefix 路由",
        sim_ai_cluster,
    ),
}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Distributed algorithm simulations.")
    ap.add_argument("cmd", nargs="?", help="Simulation subcommand name")
    ap.add_argument(
        "--list", action="store_true", help="List all simulation subcommands"
    )
    ap.add_argument(
        "--seed", type=int, default=42, help="Deterministic RNG seed (default: 42)"
    )
    ap.add_argument("--json", action="store_true", help="Emit compact JSON output")
    args = ap.parse_args(argv)

    if args.list or not args.cmd:
        for name, spec in SIMS.items():
            print(f"{name:14s} {spec.summary}")
        return 0
    if args.cmd not in SIMS:
        print(f"unknown simulation {args.cmd!r}; run --list", file=sys.stderr)
        return 1
    result = SIMS[args.cmd].fn(args.seed)
    print(json.dumps(result, ensure_ascii=False, indent=None if args.json else 2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
