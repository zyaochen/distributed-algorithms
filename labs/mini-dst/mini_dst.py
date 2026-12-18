#!/usr/bin/env python3
"""Mini-DST: Deterministic Simulation Testing harness for 5-node Raft.

Pure Python 3.10+ standard library discrete-event simulator with deterministic
chaos injection (packet drop, latency/reordering, partitions, crash/restart,
WAL torn tail writes), live safety oracles, and three toggleable Raft defects.
"""

from __future__ import annotations

import argparse
import heapq
import json
import random
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, NamedTuple

NODES: tuple[str, ...] = ("S0", "S1", "S2", "S3", "S4")
QUORUM = 3
BUG_MODES = ("none", "no-current-term-commit", "stale-matched-idx", "no-prevote")
HEARTBEAT_INTERVAL, PREVOTE_LEASE = 6, 14
ELECTION_MIN, ELECTION_MAX = 20, 36
DROP_RATE, MAX_ENTRIES_PER_RPC = 0.06, 1
STAT_KEYS = (
    "committed_count", "max_term", "elections", "leader_changes",
    "unnecessary_stepdowns", "partitions", "crashes", "torn_writes",
    "messages_sent", "messages_dropped", "client_writes", "events_processed",
)  # fmt: skip


class LogEntry(NamedTuple):
    term: int
    cmd: str


@dataclass
class NodeState:
    node_id: str
    current_term: int = 0
    voted_for: str | None = None
    log: list[LogEntry] = field(default_factory=list)
    persisted_len: int = 0
    role: str = "follower"
    commit_index: int = 0
    last_leader_tick: int = -(10**6)
    last_quorum_tick: int = -(10**6)
    next_index: dict[str, int] = field(default_factory=dict)
    match_index: dict[str, int] = field(default_factory=dict)
    votes: set[str] = field(default_factory=set)
    prevotes: set[str] = field(default_factory=set)
    prevote_term: int = 0
    peer_acks: dict[str, int] = field(default_factory=dict)
    alive: bool = True
    incarnation: int = 0
    election_deadline: int = 0

    def last_term(self) -> int:
        return self.log[self.persisted_len - 1].term if self.persisted_len > 0 else 0

    def reset_volatile(self) -> None:
        self.role, self.commit_index = "follower", 0
        self.last_leader_tick = self.last_quorum_tick = -(10**6)
        self.votes, self.prevotes = set(), set()
        self.next_index, self.match_index, self.peer_acks = {}, {}, {}

    def snapshot(self) -> dict[str, Any]:
        s = max(1, len(self.log) - 4)
        tail = [
            {"idx": s + i, "term": e.term, "cmd": e.cmd}
            for i, e in enumerate(self.log[s - 1 :])
        ]
        return {
            "role": self.role, "term": self.current_term, "alive": self.alive,
            "commit_index": self.commit_index, "persisted_len": self.persisted_len,
            "log_len": len(self.log), "log_tail": tail,
            "match_index": dict(sorted(self.match_index.items())),
            "voted_for": self.voted_for,
        }  # fmt: skip


@dataclass
class SimulationResult:
    seed: int
    bug: str
    ticks: int
    violated: bool
    violation_type: str | None
    violation_detail: dict[str, Any] | None
    stats: dict[str, int]
    timeline: list[dict[str, Any]]
    committed_history: dict[int, dict[str, Any]]
    trace_steps: list[dict[str, Any]]

    def to_summary_dict(self) -> dict[str, Any]:
        return {
            "seed": self.seed, "bug": self.bug, "ticks": self.ticks,
            "violated": self.violated, "violation_type": self.violation_type,
            "violation_detail": self.violation_detail, "stats": self.stats,
            "timeline_tail": self.timeline[-25:],
        }  # fmt: skip


class MiniDST:
    """Single-threaded deterministic Raft simulator with live invariant oracle."""

    def __init__(
        self,
        seed: int,
        ticks: int = 2500,
        bug: str = "none",
        record_trace: bool = False,
    ) -> None:
        if bug not in BUG_MODES:
            raise ValueError(f"Unknown bug mode {bug!r}; expected one of {BUG_MODES}")
        self.seed, self.max_ticks, self.bug = seed, ticks, bug
        self.record_trace = record_trace
        master = random.Random(seed)
        self.chaos_rng = random.Random(master.getrandbits(64))
        self.net_rng = random.Random(master.getrandbits(64))
        self.timer_rng = random.Random(master.getrandbits(64))
        self.tick = self._seq = self._cmd_seq = 0
        self.queue: list[tuple[int, int, str, tuple[Any, ...]]] = []
        self.nodes = {nid: NodeState(nid) for nid in NODES}
        self.groups: list[set[str]] = [set(NODES)]
        self.leaders_by_term: dict[int, str] = {}
        self.committed_history: dict[int, dict[str, Any]] = {}
        self.violated = False
        self.violation_type: str | None = None
        self.violation_detail: dict[str, Any] | None = None
        self.stats = dict.fromkeys(STAT_KEYS, 0)
        self.timeline: list[dict[str, Any]] = []
        self.trace_steps: list[dict[str, Any]] = []
        self._recent_msgs: list[dict[str, Any]] = []

    def _sched(self, at: int, kind: str, args: tuple[Any, ...] = ()) -> None:
        if at <= self.max_ticks:
            self._seq += 1
            heapq.heappush(self.queue, (at, self._seq, kind, args))

    def _log(self, text: str) -> None:
        self.timeline.append({"tick": self.tick, "event": text})
        if not self.record_trace:
            return
        hist = {str(k): v for k, v in sorted(self.committed_history.items())}
        self.trace_steps.append({
            "tick": self.tick, "event": text,
            "partition": [sorted(g) for g in self.groups],
            "nodes": {nid: self.nodes[nid].snapshot() for nid in NODES},
            "committed_history": hist, "recent_messages": self._recent_msgs[-12:],
        })  # fmt: skip
        self._recent_msgs = []

    def _send(
        self, kind: str, src: str, dst: str, term: int, pl: tuple[Any, ...]
    ) -> None:
        self.stats["messages_sent"] += 1
        connected = any(src in g and dst in g for g in self.groups)
        dropped = (not connected) or (self.net_rng.random() < DROP_RATE)
        if self.record_trace:
            self._recent_msgs.append({
                "tick": self.tick, "kind": kind, "src": src, "dst": dst,
                "term": term, "dropped": dropped,
            })  # fmt: skip
        if dropped:
            self.stats["messages_dropped"] += 1
            return
        lo, hi = (1, 4) if self.net_rng.random() < 0.85 else (6, 13)
        at = self.tick + self.net_rng.randint(lo, hi)
        self._sched(at, "MSG", (kind, src, dst, term, pl))

    def _broadcast(self, kind: str, src: str, term: int, pl: tuple[Any, ...]) -> None:
        for peer in NODES:
            if peer != src:
                self._send(kind, src, peer, term, pl)

    def _ae_reply(
        self, dst: NodeState, src: str, ok: bool, m: int = 0, c: int = 0
    ) -> None:
        self._send("AppendEntriesResp", dst.node_id, src, dst.current_term, (ok, m, c))

    # -- Live Safety Oracles -------------------------------------------

    def _fail(self, vtype: str, **detail: Any) -> None:
        if not self.violated:
            self.violated, self.violation_type = True, vtype
            self.violation_detail = {"tick": self.tick, "type": vtype, **detail}
            self._log(f"SAFETY_VIOLATION({vtype}): {detail}")

    def _check_log_matching(self, n: NodeState, start_idx: int) -> None:
        if not (1 <= start_idx <= len(n.log)):
            return
        for o in self.nodes.values():
            if o.node_id == n.node_id:
                continue
            for idx in range(start_idx, min(len(n.log), len(o.log)) + 1):
                if (
                    n.log[idx - 1].term == o.log[idx - 1].term
                    and n.log[:idx] != o.log[:idx]
                ):
                    self._fail(
                        "LogMatching", index=idx, term=n.log[idx - 1].term,
                        node_a=n.node_id, node_b=o.node_id,
                    )  # fmt: skip
                    return

    def _check_overwrite(self, n: NodeState, idx: int, new_e: LogEntry) -> None:
        rec = self.committed_history.get(idx)
        if rec is None:
            return
        cur, exp = n.log[idx - 1], (rec["term"], rec["cmd"])
        if (cur.term, cur.cmd) == exp and (new_e.term, new_e.cmd) != exp:
            conf = {"term": new_e.term, "cmd": new_e.cmd, "node": n.node_id}
            self._fail(
                "StateMachineSafety", reason="committed_entry_overwritten",
                conflict_index=idx, node=n.node_id,
                first_committed=rec, conflicting=conf,
            )  # fmt: skip

    def _advance_node_commit(self, n: NodeState, target: int) -> None:
        bounded = min(target, len(n.log))
        if bounded <= n.commit_index:
            return
        old_ci, n.commit_index = n.commit_index, bounded
        for idx in range(old_ci + 1, bounded + 1):
            e, rec = n.log[idx - 1], self.committed_history.get(idx)
            if rec is None:
                self.committed_history[idx] = {
                    "term": e.term, "cmd": e.cmd, "node": n.node_id, "tick": self.tick,
                }  # fmt: skip
                self.stats["committed_count"] = len(self.committed_history)
                self._log(f"{n.node_id} committed idx={idx} (T{e.term}, {e.cmd})")
            elif (rec["term"], rec["cmd"]) != (e.term, e.cmd):
                conf = {"term": e.term, "cmd": e.cmd, "node": n.node_id, "tick": self.tick}  # fmt: skip
                self._fail(
                    "StateMachineSafety", reason="conflicting_commit",
                    conflict_index=idx, first_committed=rec, conflicting=conf,
                )  # fmt: skip
                return

    # -- Raft Protocol State Machine -----------------------------------

    def _schedule_election(self, n: NodeState) -> None:
        dl = self.tick + self.timer_rng.randint(ELECTION_MIN, ELECTION_MAX)
        n.election_deadline = dl
        self._sched(dl, "ELECTION_TIMEOUT", (n.node_id, n.incarnation, dl))

    def _step_down(self, n: NodeState, new_term: int) -> None:
        if new_term > n.current_term:
            n.current_term, n.voted_for = new_term, None
            self.stats["max_term"] = max(self.stats["max_term"], new_term)
        n.role = "follower"
        n.votes.clear()
        n.prevotes.clear()

    def _up_to_date(self, c_term: int, c_idx: int, voter: NodeState) -> bool:
        vt, vi = voter.last_term(), voter.persisted_len
        return c_term > vt or (c_term == vt and c_idx >= vi)

    def _on_election_timeout(self, nid: str, inc: int, dl: int) -> None:
        n = self.nodes[nid]
        if (
            not n.alive
            or n.incarnation != inc
            or n.role == "leader"
            or n.election_deadline != dl
        ):
            return
        if self.bug == "no-prevote":
            self._start_election(n)
            return
        n.prevote_term, n.prevotes = n.current_term + 1, {nid}
        self._broadcast("PreVoteReq", nid, n.prevote_term, (n.persisted_len, n.last_term()))  # fmt: skip
        self._schedule_election(n)

    def _start_election(self, n: NodeState) -> None:
        n.log = n.log[: n.persisted_len]
        n.current_term += 1
        self.stats["max_term"] = max(self.stats["max_term"], n.current_term)
        n.role, n.voted_for = "candidate", n.node_id
        n.votes, n.prevotes = {n.node_id}, set()
        self.stats["elections"] += 1
        self._log(f"{n.node_id} starts election T{n.current_term}")
        self._broadcast("RequestVoteReq", n.node_id, n.current_term, (n.persisted_len, n.last_term()))  # fmt: skip
        self._schedule_election(n)

    def _become_leader(self, n: NodeState) -> None:
        n.log = n.log[: n.persisted_len]
        n.role, n.last_quorum_tick = "leader", self.tick
        n.peer_acks = {n.node_id: self.tick}
        self.stats["leader_changes"] += 1
        prev = self.leaders_by_term.get(n.current_term)
        if prev is not None and prev != n.node_id:
            self._fail(
                "ElectionSafety", term=n.current_term,
                existing_leader=prev, new_leader=n.node_id,
            )  # fmt: skip
            return
        self.leaders_by_term[n.current_term] = n.node_id
        n.next_index = {p: len(n.log) + 1 for p in NODES if p != n.node_id}
        # Bug "stale-matched-idx" skips resetting peer match_index across terms.
        if self.bug != "stale-matched-idx":
            n.match_index = dict.fromkeys(NODES, 0)
        n.match_index[n.node_id] = n.persisted_len
        self._log(
            f"{n.node_id} became LEADER T{n.current_term} "
            f"(log_len={len(n.log)}, match={n.match_index})"
        )
        self._broadcast_ae(n)
        hb = (n.node_id, n.incarnation, n.current_term)
        self._sched(self.tick + HEARTBEAT_INTERVAL, "HEARTBEAT", hb)

    def _sched_fsync(
        self, n: NodeState, tlen: int, reply_to: str | None, lc: int
    ) -> None:
        meta = (
            n.node_id, n.incarnation, tlen, n.log[tlen - 1].term,
            reply_to, n.current_term, lc,
        )  # fmt: skip
        self._sched(self.tick + self.net_rng.randint(1, 2), "WAL_FSYNC", (meta,))

    def _append_leader_entry(self, n: NodeState, cmd: str) -> None:
        n.log.append(LogEntry(n.current_term, cmd))
        self._check_log_matching(n, len(n.log))
        self._sched_fsync(n, len(n.log), None, n.commit_index)

    def _on_heartbeat(self, nid: str, inc: int, term: int) -> None:
        n = self.nodes[nid]
        if n.alive and n.incarnation == inc and n.role == "leader" and n.current_term == term:  # fmt: skip
            self._broadcast_ae(n)
            self._sched(self.tick + HEARTBEAT_INTERVAL, "HEARTBEAT", (nid, inc, term))

    def _broadcast_ae(self, ldr: NodeState) -> None:
        for peer in NODES:
            if peer == ldr.node_id:
                continue
            ni = max(1, ldr.next_index.get(peer, len(ldr.log) + 1))
            pidx = min(ni - 1, len(ldr.log))
            pterm = ldr.log[pidx - 1].term if pidx > 0 else 0
            chunk = tuple(ldr.log[pidx : pidx + MAX_ENTRIES_PER_RPC])
            pl = (pidx, pterm, chunk, ldr.commit_index)
            self._send("AppendEntriesReq", ldr.node_id, peer, ldr.current_term, pl)

    def _try_advance_leader_commit(self, ldr: NodeState) -> None:
        ldr.match_index[ldr.node_id] = ldr.persisted_len
        for idx in range(len(ldr.log), ldr.commit_index, -1):
            replicated = sum(1 for nid in NODES if ldr.match_index.get(nid, 0) >= idx)
            # Bug "no-current-term-commit" drops Raft §5.4.2 current-term guard.
            term_ok = (
                self.bug == "no-current-term-commit"
                or ldr.log[idx - 1].term == ldr.current_term
            )
            if replicated >= QUORUM and term_ok:
                self._advance_node_commit(ldr, idx)
                return

    def _on_message(
        self, kind: str, src: str, dst_id: str, term: int, pl: tuple[Any, ...]
    ) -> None:
        dst = self.nodes[dst_id]
        if not dst.alive:
            return
        if kind == "PreVoteReq":
            active = self.tick - dst.last_leader_tick < PREVOTE_LEASE or (
                dst.role == "leader"
                and self.tick - dst.last_quorum_tick < PREVOTE_LEASE
            )
            ok = (not active) and term > dst.current_term and self._up_to_date(pl[1], pl[0], dst)  # fmt: skip
            self._send("PreVoteResp", dst_id, src, dst.current_term, (term, ok))
        elif kind == "PreVoteResp":
            if dst.role == "follower" and pl[0] == dst.prevote_term and pl[1]:
                dst.prevotes.add(src)
                if len(dst.prevotes) >= QUORUM:
                    self._start_election(dst)
        elif kind == "RequestVoteReq":
            self._handle_rv_req(dst, src, term, pl[0], pl[1])
        elif kind == "RequestVoteResp":
            if term > dst.current_term:
                self._step_down(dst, term)
            elif dst.role == "candidate" and term == dst.current_term and pl[0]:
                dst.votes.add(src)
                if len(dst.votes) >= QUORUM:
                    self._become_leader(dst)
        elif kind == "AppendEntriesReq":
            self._handle_ae_req(dst, src, term, pl)
        elif kind == "AppendEntriesResp":
            self._handle_ae_resp(dst, src, term, pl)

    def _handle_rv_req(
        self, dst: NodeState, src: str, term: int, lidx: int, lterm: int
    ) -> None:
        if term > dst.current_term:
            if dst.role == "leader" and self.tick - dst.last_quorum_tick < PREVOTE_LEASE:  # fmt: skip
                self.stats["unnecessary_stepdowns"] += 1
                self._log(
                    f"{dst.node_id} leader T{dst.current_term} "
                    f"disrupted by RV T{term} from {src}"
                )
            self._step_down(dst, term)
        ok = (
            term == dst.current_term
            and (dst.voted_for is None or dst.voted_for == src)
            and self._up_to_date(lterm, lidx, dst)
        )
        if ok:
            dst.voted_for = src
            self._schedule_election(dst)
        self._send("RequestVoteResp", dst.node_id, src, dst.current_term, (ok,))

    def _handle_ae_req(
        self, dst: NodeState, src: str, term: int, pl: tuple[Any, ...]
    ) -> None:
        pidx, pterm, entries, lcommit = pl
        if term < dst.current_term:
            self._ae_reply(dst, src, False)
            return
        if term > dst.current_term:
            self._step_down(dst, term)
        elif dst.role != "follower":
            dst.role = "follower"
        dst.last_leader_tick = self.tick
        self._schedule_election(dst)

        if pidx > len(dst.log):
            self._ae_reply(dst, src, False, c=len(dst.log) + 1)
            return
        if pidx > 0 and dst.log[pidx - 1].term != pterm:
            bad, cidx = dst.log[pidx - 1].term, pidx
            while cidx > 1 and dst.log[cidx - 2].term == bad:
                cidx -= 1
            self._ae_reply(dst, src, False, c=cidx)
            return

        changed = self._apply_entries(dst, pidx, entries)
        if self.violated:
            return
        if changed is not None:
            self._check_log_matching(dst, changed)
            if self.violated:
                return
        midx = pidx + len(entries)
        if midx <= dst.persisted_len:
            if lcommit > dst.commit_index:
                self._advance_node_commit(dst, min(lcommit, midx))
            self._ae_reply(dst, src, True, m=midx)
        else:
            self._sched_fsync(dst, midx, src, lcommit)

    def _apply_entries(
        self, dst: NodeState, pidx: int, entries: tuple[LogEntry, ...]
    ) -> int | None:
        changed: int | None = None
        for offset, entry in enumerate(entries):
            idx = pidx + 1 + offset
            if idx <= len(dst.log):
                if dst.log[idx - 1].term != entry.term:
                    self._check_overwrite(dst, idx, entry)
                    if self.violated:
                        return changed
                    dst.log = dst.log[: idx - 1]
                    dst.persisted_len = min(dst.persisted_len, idx - 1)
                    dst.log.append(entry)
                    changed = idx if changed is None else changed
            else:
                dst.log.append(entry)
                changed = idx if changed is None else changed
        return changed

    def _handle_ae_resp(
        self, dst: NodeState, src: str, term: int, pl: tuple[Any, ...]
    ) -> None:
        ok, midx, cidx = pl
        if term > dst.current_term:
            self._step_down(dst, term)
            return
        if dst.role != "leader" or term != dst.current_term:
            return
        dst.peer_acks[src] = dst.peer_acks[dst.node_id] = self.tick
        if sum(1 for t in dst.peer_acks.values() if self.tick - t < PREVOTE_LEASE) >= QUORUM:  # fmt: skip
            dst.last_quorum_tick = self.tick
        if ok:
            dst.match_index[src] = max(dst.match_index.get(src, 0), midx)
            dst.next_index[src] = max(dst.next_index.get(src, 1), dst.match_index[src] + 1)  # fmt: skip
            self._try_advance_leader_commit(dst)
        else:
            cur = dst.next_index.get(src, len(dst.log) + 1)
            dst.next_index[src] = max(1, min(cur - 1, cidx) if cidx > 0 else cur - 1)

    def _on_wal_fsync(self, meta: tuple[Any, ...]) -> None:
        nid, inc, tlen, eterm, reply_to, req_t, lc = meta
        n = self.nodes[nid]
        if not n.alive or n.incarnation != inc or len(n.log) < tlen or n.log[tlen - 1].term != eterm:  # fmt: skip
            return
        n.persisted_len = max(n.persisted_len, tlen)
        if reply_to is None:
            if n.role == "leader" and n.current_term == req_t:
                self._try_advance_leader_commit(n)
        elif n.current_term == req_t:
            if lc > n.commit_index:
                self._advance_node_commit(n, min(lc, n.persisted_len))
            self._ae_reply(n, reply_to, True, m=tlen)

    # -- Deterministic Chaos Fault Injector ----------------------------

    def _on_client_write(self) -> None:
        leaders = [n for n in self.nodes.values() if n.alive and n.role == "leader"]
        if leaders:
            t = self.chaos_rng.choice(leaders)
            self._cmd_seq += 1
            self.stats["client_writes"] += 1
            self._append_leader_entry(t, f"k{self._cmd_seq}=v{t.current_term}")
            if len(leaders) > 1 and self.chaos_rng.random() < 0.6:
                other = next(n for n in leaders if n.node_id != t.node_id)
                self._cmd_seq += 1
                self.stats["client_writes"] += 1
                self._append_leader_entry(other, f"k{self._cmd_seq}=v{other.current_term}")  # fmt: skip
        self._sched(self.tick + self.chaos_rng.randint(10, 20), "CHAOS_CLIENT")

    def _on_chaos_partition(self) -> None:
        leaders = [n.node_id for n in self.nodes.values() if n.alive and n.role == "leader"]  # fmt: skip
        roll = self.chaos_rng.random()
        if leaders and roll < 0.50:
            ldr = self.chaos_rng.choice(leaders)
            minority = {ldr, self.chaos_rng.choice([n for n in NODES if n != ldr])}
        elif roll < 0.85:
            minority = {self.chaos_rng.choice(NODES)}
        else:
            minority = set(self.chaos_rng.sample(NODES, 2))
        majority = set(NODES) - minority
        self.groups = [minority, majority]
        self.stats["partitions"] += 1
        self._log(f"PARTITION {sorted(minority)} | {sorted(majority)}")
        heal_at = self.tick + self.chaos_rng.randint(55, 105)
        self._sched(heal_at, "CHAOS_HEAL")
        self._sched(heal_at + self.chaos_rng.randint(35, 75), "CHAOS_PARTITION")

    def _on_chaos_crash(self) -> None:
        alive = [n for n in self.nodes.values() if n.alive]
        if len(alive) >= 4:
            leaders = [n for n in alive if n.role == "leader"]
            use_ldr = bool(leaders) and self.chaos_rng.random() < 0.55
            victim = self.chaos_rng.choice(leaders if use_ldr else alive)
            victim.alive = False
            victim.reset_volatile()
            torn = len(victim.log) - victim.persisted_len
            if torn > 0:
                victim.log = victim.log[: victim.persisted_len]
                self.stats["torn_writes"] += 1
            self.stats["crashes"] += 1
            note = f" (WAL torn_write dropped {torn} unfsynced)" if torn > 0 else ""
            self._log(f"CRASH {victim.node_id} at T{victim.current_term}{note}")
            dt = self.chaos_rng.randint(30, 65)
            self._sched(self.tick + dt, "CHAOS_RESTART", (victim.node_id,))
        self._sched(self.tick + self.chaos_rng.randint(75, 140), "CHAOS_CRASH")

    def _on_chaos_restart(self, nid: str) -> None:
        n = self.nodes[nid]
        n.alive, n.incarnation = True, n.incarnation + 1
        n.reset_volatile()
        self._log(f"RESTART {nid} (T{n.current_term}, persisted_len={n.persisted_len})")
        self._schedule_election(n)

    def _on_chaos_heal(self) -> None:
        if len(self.groups) > 1:
            self.groups = [set(NODES)]
            self._log("HEAL all nodes connected")

    def run(self) -> SimulationResult:
        for n in self.nodes.values():
            self._schedule_election(n)
        self._sched(self.chaos_rng.randint(12, 24), "CHAOS_CLIENT")
        self._sched(self.chaos_rng.randint(50, 90), "CHAOS_PARTITION")
        self._sched(self.chaos_rng.randint(70, 120), "CHAOS_CRASH")
        self._log(f"INIT seed={self.seed} bug={self.bug} nodes={list(NODES)}")
        dispatch = {
            "MSG": self._on_message, "ELECTION_TIMEOUT": self._on_election_timeout,
            "HEARTBEAT": self._on_heartbeat, "WAL_FSYNC": self._on_wal_fsync,
            "CHAOS_CLIENT": self._on_client_write,
            "CHAOS_PARTITION": self._on_chaos_partition,
            "CHAOS_HEAL": self._on_chaos_heal, "CHAOS_CRASH": self._on_chaos_crash,
            "CHAOS_RESTART": self._on_chaos_restart,
        }  # fmt: skip
        while self.queue and not self.violated:
            deliver_tick, _seq, kind, args = heapq.heappop(self.queue)
            if deliver_tick > self.max_ticks:
                break
            self.tick = deliver_tick
            self.stats["events_processed"] += 1
            dispatch[kind](*args)

        if not self.violated:
            for n in self.nodes.values():
                self._check_log_matching(n, 1)
                if self.violated:
                    break
        return SimulationResult(
            self.seed, self.bug, self.tick, self.violated, self.violation_type,
            self.violation_detail, dict(self.stats), list(self.timeline),
            dict(self.committed_history), list(self.trace_steps),
        )  # fmt: skip


def run_simulation(
    seed: int, ticks: int = 2500, bug: str = "none", record_trace: bool = False
) -> SimulationResult:
    return MiniDST(seed=seed, ticks=ticks, bug=bug, record_trace=record_trace).run()


def _hit_report(
    res: SimulationResult, vtype: str | None, detail: dict[str, Any] | None
) -> dict[str, Any]:
    return {
        "found": True, "bug": res.bug, "seeds_scanned": res.seed + 1,
        "seed": res.seed, "ticks": res.ticks, "violation_type": vtype,
        "violation_detail": detail, "stats": res.stats, "timeline": res.timeline[-20:],
    }  # fmt: skip


def hunt(bug: str, seeds: int = 200, ticks: int = 2500) -> dict[str, Any]:
    """Scan seeds 0..seeds-1 and return the smallest seed reproducing a failure."""
    if bug not in BUG_MODES:
        raise ValueError(f"Unknown bug mode {bug!r}")
    for seed in range(seeds):
        res = run_simulation(seed=seed, ticks=ticks, bug=bug)
        if res.violated:
            return _hit_report(res, res.violation_type, res.violation_detail)
        if bug == "no-prevote" and res.stats["unnecessary_stepdowns"] > 0:
            base = run_simulation(seed=seed, ticks=ticks, bug="none")
            if res.stats["max_term"] > base.stats["max_term"]:
                detail = {
                    "max_term": res.stats["max_term"],
                    "baseline_max_term": base.stats["max_term"],
                    "max_term_spike": res.stats["max_term"] - base.stats["max_term"],
                    "unnecessary_stepdowns": res.stats["unnecessary_stepdowns"],
                }
                return _hit_report(res, "TermStorm", detail)
    return {
        "found": False, "bug": bug, "seeds_scanned": seeds,
        "seed": None, "violation_type": None, "violation_detail": None,
    }  # fmt: skip


def export_trace(
    bug: str, seed: int, ticks: int = 2500, out_path: str | None = None
) -> dict[str, Any]:
    res = run_simulation(seed=seed, ticks=ticks, bug=bug, record_trace=True)
    meta = {
        "simulator": "mini-dst", "version": "1.0", "nodes": list(NODES),
        "quorum": QUORUM, "max_ticks": ticks, "final_tick": res.ticks,
    }  # fmt: skip
    trace = {
        "meta": meta, "seed": seed, "bug": bug, "violated": res.violated,
        "violation_type": res.violation_type, "violation_detail": res.violation_detail,
        "stats": res.stats, "steps": res.trace_steps,
    }  # fmt: skip
    if out_path is not None:
        dest = Path(out_path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(json.dumps(trace, indent=2, sort_keys=True) + "\n", encoding="utf-8")  # fmt: skip
    return trace


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Mini-DST: Deterministic Raft simulator")  # fmt: skip
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_run = sub.add_parser("run", help="Run a single deterministic simulation")
    p_run.add_argument("--seed", type=int, default=42)
    p_run.add_argument("--ticks", type=int, default=2500)
    p_run.add_argument("--bug", choices=BUG_MODES, default="none")
    p_run.add_argument("--json", action="store_true")
    p_hunt = sub.add_parser("hunt", help="Search seeds to find minimal counterexample")
    p_hunt.add_argument("--bug", choices=BUG_MODES, required=True)
    p_hunt.add_argument("--seeds", type=int, default=200)
    p_hunt.add_argument("--ticks", type=int, default=2500)
    p_hunt.add_argument("--json", action="store_true")
    p_exp = sub.add_parser("export-trace", help="Export structured JSON trace")
    p_exp.add_argument("--bug", choices=BUG_MODES, default="none")
    p_exp.add_argument("--seed", type=int, required=True)
    p_exp.add_argument("--ticks", type=int, default=2500)
    p_exp.add_argument("--out", required=True)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    if args.cmd == "run":
        res = run_simulation(seed=args.seed, ticks=args.ticks, bug=args.bug)
        if args.json:
            print(json.dumps(res.to_summary_dict(), indent=2, sort_keys=True))
        else:
            st = f"VIOLATED ({res.violation_type})" if res.violated else "PASS"
            s = res.stats
            print(f"[mini-dst run] bug={res.bug} seed={res.seed} ticks={res.ticks} status={st}")  # fmt: skip
            print(
                f"  committed={s['committed_count']} max_term={s['max_term']} "
                f"elections={s['elections']} stepdowns={s['unnecessary_stepdowns']} "
                f"partitions={s['partitions']} crashes={s['crashes']} torn_writes={s['torn_writes']}"
            )
            if res.violation_detail:
                print(f"  detail: {json.dumps(res.violation_detail, sort_keys=True)}")
        return 1 if res.violated else 0
    if args.cmd == "hunt":
        rep = hunt(bug=args.bug, seeds=args.seeds, ticks=args.ticks)
        if args.json:
            print(json.dumps(rep, indent=2, sort_keys=True))
        elif not rep["found"]:
            print(f"[mini-dst hunt] bug={rep['bug']} scanned={rep['seeds_scanned']} -> no violation")  # fmt: skip
        else:
            d = rep["violation_detail"] or {}
            print(
                f"[mini-dst hunt] FOUND bug={rep['bug']} seed={rep['seed']} "
                f"(scanned={rep['seeds_scanned']}) type={rep['violation_type']} "
                f"tick={rep['ticks']} conflict_index={d.get('conflict_index', '-')}"
            )
            print(f"  detail: {json.dumps(d, sort_keys=True)}")
            for item in rep.get("timeline", []):
                print(f"    t={item['tick']:>4d}  {item['event']}")
        return 0
    trace = export_trace(bug=args.bug, seed=args.seed, ticks=args.ticks, out_path=args.out)  # fmt: skip
    print(
        f"[mini-dst export-trace] wrote {len(trace['steps'])} steps to {args.out} "
        f"(violated={trace['violated']}, seed={args.seed}, bug={args.bug})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
