/**
 * Mini-DST Browser Engine — Deterministic Simulation Testing harness for 5-node Raft.
 *
 * Isomorphic pure-JS port of labs/mini-dst/mini_dst.py:
 * - Deterministic Mulberry32 PRNG with isolated sub-streams (chaos / net / timer)
 * - Binary min-heap discrete-event scheduler
 * - 5-node Raft protocol state machine with toggleable industrial defects:
 *     "none"                   — Full guardrails (Pre-Vote + §5.4.2 + match_index reset)
 *     "no-current-term-commit" — Drops Raft §5.4.2 (reproduces Figure 8 ghost overwrite)
 *     "stale-matched-idx"      — Drops match_index reset on election (ClickHouse #134150 style)
 *     "no-prevote"             — Drops Pre-Vote lease guard (isolated node term storm)
 * - Live safety oracles: ElectionSafety, LogMatching, StateMachineSafety
 */
(function (root) {
  "use strict";

  const NODES = ["S0", "S1", "S2", "S3", "S4"];
  const QUORUM = 3;
  const BUG_MODES = ["none", "no-current-term-commit", "stale-matched-idx", "no-prevote"];
  const HEARTBEAT_INTERVAL = 6;
  const PREVOTE_LEASE = 14;
  const ELECTION_MIN = 20;
  const ELECTION_MAX = 36;
  const MAX_ENTRIES_PER_RPC = 1;

  // -- Deterministic PRNG (Mulberry32) ---------------------------------------

  function hashSeed(seed, salt) {
    let h = ((seed >>> 0) ^ (salt >>> 0)) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
    return (h ^ (h >>> 16)) >>> 0;
  }

  function createRng(seed, salt) {
    let state = hashSeed(seed, salt) || 0x9e3779b9;
    function nextUint32() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0);
    }
    return {
      random() {
        return nextUint32() / 4294967296;
      },
      randint(lo, hi) {
        return lo + (nextUint32() % (hi - lo + 1));
      },
      choice(arr) {
        return arr[nextUint32() % arr.length];
      },
      sample(arr, k) {
        const copy = arr.slice();
        const out = [];
        for (let i = 0; i < k && copy.length > 0; i++) {
          const idx = nextUint32() % copy.length;
          out.push(copy.splice(idx, 1)[0]);
        }
        return out;
      },
    };
  }

  // -- Binary Min-Heap for Discrete Events -----------------------------------

  class EventHeap {
    constructor() {
      this.items = [];
    }
    get length() {
      return this.items.length;
    }
    push(ev) {
      this.items.push(ev);
      this._siftUp(this.items.length - 1);
    }
    pop() {
      if (this.items.length === 0) return null;
      const top = this.items[0];
      const last = this.items.pop();
      if (this.items.length > 0) {
        this.items[0] = last;
        this._siftDown(0);
      }
      return top;
    }
    _less(a, b) {
      return a.at !== b.at ? a.at < b.at : a.seq < b.seq;
    }
    _siftUp(i) {
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (this._less(this.items[i], this.items[p])) {
          const tmp = this.items[i];
          this.items[i] = this.items[p];
          this.items[p] = tmp;
          i = p;
        } else {
          break;
        }
      }
    }
    _siftDown(i) {
      const n = this.items.length;
      while (true) {
        let best = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && this._less(this.items[l], this.items[best])) best = l;
        if (r < n && this._less(this.items[r], this.items[best])) best = r;
        if (best === i) break;
        const tmp = this.items[i];
        this.items[i] = this.items[best];
        this.items[best] = tmp;
        i = best;
      }
    }
  }

  // -- Node State ------------------------------------------------------------

  function createNode(nodeId) {
    return {
      nodeId,
      currentTerm: 0,
      votedFor: null,
      log: [], // { term, cmd }
      persistedLen: 0,
      role: "follower",
      commitIndex: 0,
      lastLeaderTick: -1000000,
      lastQuorumTick: -1000000,
      nextIndex: {},
      matchIndex: {},
      votes: new Set(),
      prevotes: new Set(),
      prevoteTerm: 0,
      peerAcks: {},
      alive: true,
      incarnation: 0,
      electionDeadline: 0,
    };
  }

  function lastTerm(n) {
    return n.persistedLen > 0 ? n.log[n.persistedLen - 1].term : 0;
  }

  function resetVolatile(n) {
    n.role = "follower";
    n.commitIndex = 0;
    n.lastLeaderTick = -1000000;
    n.lastQuorumTick = -1000000;
    n.votes.clear();
    n.prevotes.clear();
    n.nextIndex = {};
    n.matchIndex = {};
    n.peerAcks = {};
  }

  function snapshotNode(n) {
    const start = Math.max(1, n.log.length - 4);
    const tail = [];
    for (let i = start - 1; i < n.log.length; i++) {
      tail.push({ idx: i + 1, term: n.log[i].term, cmd: n.log[i].cmd });
    }
    const mi = {};
    for (const k of Object.keys(n.matchIndex).sort()) {
      mi[k] = n.matchIndex[k];
    }
    return {
      role: n.role,
      term: n.currentTerm,
      alive: n.alive,
      commit_index: n.commitIndex,
      persisted_len: n.persistedLen,
      log_len: n.log.length,
      log_tail: tail,
      match_index: mi,
      voted_for: n.votedFor,
    };
  }

  // -- Mini-DST Simulator Class ----------------------------------------------

  class MiniDST {
    constructor(opts) {
      const cfg = opts || {};
      this.seed = Number.isFinite(cfg.seed) ? (cfg.seed | 0) : 42;
      this.maxTicks = Number.isFinite(cfg.ticks) ? cfg.ticks : 2500;
      this.bug = cfg.bug || "none";
      if (!BUG_MODES.includes(this.bug)) {
        throw new Error(`Unknown bug mode: ${this.bug}`);
      }
      this.dropRate = Number.isFinite(cfg.dropRate) ? cfg.dropRate : 0.06;
      this.partitionProb = Number.isFinite(cfg.partitionProb) ? cfg.partitionProb : 1.0;
      this.recordTrace = Boolean(cfg.recordTrace);

      this.chaosRng = createRng(this.seed, 0x1a2b3c4d);
      this.netRng = createRng(this.seed, 0x5e6f7a8b);
      this.timerRng = createRng(this.seed, 0x9c0d1e2f);

      this.tick = 0;
      this.seq = 0;
      this.cmdSeq = 0;
      this.queue = new EventHeap();
      this.nodes = {};
      for (const nid of NODES) this.nodes[nid] = createNode(nid);
      this.groups = [new Set(NODES)];
      this.leadersByTerm = {};
      this.committedHistory = {};
      this.violated = false;
      this.violationType = null;
      this.violationDetail = null;
      this.stats = {
        committed_count: 0,
        max_term: 0,
        elections: 0,
        leader_changes: 0,
        unnecessary_stepdowns: 0,
        partitions: 0,
        crashes: 0,
        torn_writes: 0,
        messages_sent: 0,
        messages_dropped: 0,
        client_writes: 0,
        events_processed: 0,
      };
      this.timeline = [];
      this.traceSteps = [];
      this.recentMsgs = [];
    }

    _sched(at, kind, args) {
      if (at <= this.maxTicks) {
        this.seq += 1;
        this.queue.push({ at, seq: this.seq, kind, args: args || null });
      }
    }

    _log(text) {
      this.timeline.push({ tick: this.tick, event: text });
      if (!this.recordTrace) return;
      const hist = {};
      for (const k of Object.keys(this.committedHistory)) {
        hist[k] = this.committedHistory[k];
      }
      const nodeSnaps = {};
      for (const nid of NODES) {
        nodeSnaps[nid] = snapshotNode(this.nodes[nid]);
      }
      this.traceSteps.push({
        tick: this.tick,
        event: text,
        partition: this.groups.map((g) => Array.from(g).sort()),
        nodes: nodeSnaps,
        committed_history: hist,
        recent_messages: this.recentMsgs.slice(-12),
      });
      this.recentMsgs = [];
    }

    _connected(a, b) {
      for (let i = 0; i < this.groups.length; i++) {
        if (this.groups[i].has(a) && this.groups[i].has(b)) return true;
      }
      return false;
    }

    _send(kind, src, dst, term, pl) {
      this.stats.messages_sent += 1;
      const connected = this._connected(src, dst);
      const dropped = !connected || this.netRng.random() < this.dropRate;
      if (this.recordTrace) {
        this.recentMsgs.push({
          tick: this.tick,
          kind,
          src,
          dst,
          term,
          dropped,
        });
      }
      if (dropped) {
        this.stats.messages_dropped += 1;
        return;
      }
      const fast = this.netRng.random() < 0.85;
      const delay = fast ? this.netRng.randint(1, 4) : this.netRng.randint(6, 13);
      this._sched(this.tick + delay, "MSG", { kind, src, dst, term, pl });
    }

    _broadcast(kind, src, term, pl) {
      for (const peer of NODES) {
        if (peer !== src) this._send(kind, src, peer, term, pl);
      }
    }

    _aeReply(dst, src, ok, m, c) {
      this._send("AppendEntriesResp", dst.nodeId, src, dst.currentTerm, {
        ok,
        m: m || 0,
        c: c || 0,
      });
    }

    // -- Live Safety Oracles -------------------------------------------------

    _fail(vtype, detail) {
      if (!this.violated) {
        this.violated = true;
        this.violationType = vtype;
        this.violationDetail = Object.assign({ tick: this.tick, type: vtype }, detail);
        this._log(`SAFETY_VIOLATION(${vtype}): ${JSON.stringify(detail)}`);
      }
    }

    _checkLogMatching(n, startIdx) {
      if (startIdx < 1 || startIdx > n.log.length) return;
      for (const nid of NODES) {
        const o = this.nodes[nid];
        if (o.nodeId === n.nodeId) continue;
        const limit = Math.min(n.log.length, o.log.length);
        for (let idx = startIdx; idx <= limit; idx++) {
          if (n.log[idx - 1].term === o.log[idx - 1].term) {
            for (let k = 0; k < idx; k++) {
              if (n.log[k].term !== o.log[k].term || n.log[k].cmd !== o.log[k].cmd) {
                this._fail("LogMatching", {
                  index: idx,
                  term: n.log[idx - 1].term,
                  node_a: n.nodeId,
                  node_b: o.nodeId,
                });
                return;
              }
            }
          }
        }
      }
    }

    _checkOverwrite(n, idx, newEntry) {
      const rec = this.committedHistory[idx];
      if (!rec) return;
      const cur = n.log[idx - 1];
      if (
        cur.term === rec.term &&
        cur.cmd === rec.cmd &&
        (newEntry.term !== rec.term || newEntry.cmd !== rec.cmd)
      ) {
        this._fail("StateMachineSafety", {
          reason: "committed_entry_overwritten",
          conflict_index: idx,
          node: n.nodeId,
          first_committed: rec,
          conflicting: { term: newEntry.term, cmd: newEntry.cmd, node: n.nodeId },
        });
      }
    }

    _advanceNodeCommit(n, target) {
      const bounded = Math.min(target, n.log.length);
      if (bounded <= n.commitIndex) return;
      const oldCi = n.commitIndex;
      n.commitIndex = bounded;
      for (let idx = oldCi + 1; idx <= bounded; idx++) {
        const e = n.log[idx - 1];
        const rec = this.committedHistory[idx];
        if (!rec) {
          this.committedHistory[idx] = {
            term: e.term,
            cmd: e.cmd,
            node: n.nodeId,
            tick: this.tick,
          };
          this.stats.committed_count = Object.keys(this.committedHistory).length;
          this._log(`${n.nodeId} committed idx=${idx} (T${e.term}, ${e.cmd})`);
        } else if (rec.term !== e.term || rec.cmd !== e.cmd) {
          this._fail("StateMachineSafety", {
            reason: "conflicting_commit",
            conflict_index: idx,
            first_committed: rec,
            conflicting: { term: e.term, cmd: e.cmd, node: n.nodeId, tick: this.tick },
          });
          return;
        }
      }
    }

    // -- Raft State Machine --------------------------------------------------

    _scheduleElection(n) {
      const dl = this.tick + this.timerRng.randint(ELECTION_MIN, ELECTION_MAX);
      n.electionDeadline = dl;
      this._sched(dl, "ELECTION_TIMEOUT", {
        nid: n.nodeId,
        inc: n.incarnation,
        dl,
      });
    }

    _stepDown(n, newTerm) {
      if (newTerm > n.currentTerm) {
        n.currentTerm = newTerm;
        n.votedFor = null;
        if (newTerm > this.stats.max_term) this.stats.max_term = newTerm;
      }
      n.role = "follower";
      n.votes.clear();
      n.prevotes.clear();
    }

    _upToDate(cTerm, cIdx, voter) {
      const vt = lastTerm(voter);
      const vi = voter.persistedLen;
      return cTerm > vt || (cTerm === vt && cIdx >= vi);
    }

    _onElectionTimeout({ nid, inc, dl }) {
      const n = this.nodes[nid];
      if (!n.alive || n.incarnation !== inc || n.role === "leader" || n.electionDeadline !== dl) {
        return;
      }
      if (this.bug === "no-prevote") {
        this._startElection(n);
        return;
      }
      n.prevoteTerm = n.currentTerm + 1;
      n.prevotes = new Set([nid]);
      this._broadcast("PreVoteReq", nid, n.prevoteTerm, {
        lidx: n.persistedLen,
        lterm: lastTerm(n),
      });
      this._scheduleElection(n);
    }

    _startElection(n) {
      n.log = n.log.slice(0, n.persistedLen);
      n.currentTerm += 1;
      if (n.currentTerm > this.stats.max_term) this.stats.max_term = n.currentTerm;
      n.role = "candidate";
      n.votedFor = n.nodeId;
      n.votes = new Set([n.nodeId]);
      n.prevotes.clear();
      this.stats.elections += 1;
      this._log(`${n.nodeId} starts election T${n.currentTerm}`);
      this._broadcast("RequestVoteReq", n.nodeId, n.currentTerm, {
        lidx: n.persistedLen,
        lterm: lastTerm(n),
      });
      this._scheduleElection(n);
    }

    _becomeLeader(n) {
      n.log = n.log.slice(0, n.persistedLen);
      n.role = "leader";
      n.lastQuorumTick = this.tick;
      n.peerAcks = { [n.nodeId]: this.tick };
      this.stats.leader_changes += 1;
      const prev = this.leadersByTerm[n.currentTerm];
      if (prev && prev !== n.nodeId) {
        this._fail("ElectionSafety", {
          term: n.currentTerm,
          existing_leader: prev,
          new_leader: n.nodeId,
        });
        return;
      }
      this.leadersByTerm[n.currentTerm] = n.nodeId;
      n.nextIndex = {};
      for (const p of NODES) {
        if (p !== n.nodeId) n.nextIndex[p] = n.log.length + 1;
      }
      // Bug "stale-matched-idx" skips resetting peer match_index across terms.
      if (this.bug !== "stale-matched-idx") {
        n.matchIndex = {};
        for (const p of NODES) n.matchIndex[p] = 0;
      }
      n.matchIndex[n.nodeId] = n.persistedLen;
      this._log(
        `${n.nodeId} became LEADER T${n.currentTerm} (log_len=${n.log.length})`
      );
      this._broadcastAe(n);
      this._sched(this.tick + HEARTBEAT_INTERVAL, "HEARTBEAT", {
        nid: n.nodeId,
        inc: n.incarnation,
        term: n.currentTerm,
      });
    }

    _schedFsync(n, tlen, replyTo, lc) {
      const meta = {
        nid: n.nodeId,
        inc: n.incarnation,
        tlen,
        eterm: n.log[tlen - 1].term,
        replyTo,
        reqTerm: n.currentTerm,
        lc,
      };
      this._sched(this.tick + this.netRng.randint(1, 2), "WAL_FSYNC", meta);
    }

    _appendLeaderEntry(n, cmd) {
      n.log.push({ term: n.currentTerm, cmd });
      this._checkLogMatching(n, n.log.length);
      this._schedFsync(n, n.log.length, null, n.commitIndex);
    }

    _onHeartbeat({ nid, inc, term }) {
      const n = this.nodes[nid];
      if (n.alive && n.incarnation === inc && n.role === "leader" && n.currentTerm === term) {
        this._broadcastAe(n);
        this._sched(this.tick + HEARTBEAT_INTERVAL, "HEARTBEAT", { nid, inc, term });
      }
    }

    _broadcastAe(ldr) {
      for (const peer of NODES) {
        if (peer === ldr.nodeId) continue;
        const ni = Math.max(1, ldr.nextIndex[peer] || ldr.log.length + 1);
        const pidx = Math.min(ni - 1, ldr.log.length);
        const pterm = pidx > 0 ? ldr.log[pidx - 1].term : 0;
        const chunk = ldr.log.slice(pidx, pidx + MAX_ENTRIES_PER_RPC);
        this._send("AppendEntriesReq", ldr.nodeId, peer, ldr.currentTerm, {
          pidx,
          pterm,
          entries: chunk,
          lcommit: ldr.commitIndex,
        });
      }
    }

    _tryAdvanceLeaderCommit(ldr) {
      ldr.matchIndex[ldr.nodeId] = ldr.persistedLen;
      for (let idx = ldr.log.length; idx > ldr.commitIndex; idx--) {
        let replicated = 0;
        for (const nid of NODES) {
          if ((ldr.matchIndex[nid] || 0) >= idx) replicated += 1;
        }
        const termOk =
          this.bug === "no-current-term-commit" ||
          ldr.log[idx - 1].term === ldr.currentTerm;
        if (replicated >= QUORUM && termOk) {
          this._advanceNodeCommit(ldr, idx);
          return;
        }
      }
    }

    _onMessage({ kind, src, dst: dstId, term, pl }) {
      const dst = this.nodes[dstId];
      if (!dst.alive) return;
      if (kind === "PreVoteReq") {
        const active =
          this.tick - dst.lastLeaderTick < PREVOTE_LEASE ||
          (dst.role === "leader" && this.tick - dst.lastQuorumTick < PREVOTE_LEASE);
        const ok =
          !active &&
          term > dst.currentTerm &&
          this._upToDate(pl.lterm, pl.lidx, dst);
        this._send("PreVoteResp", dstId, src, dst.currentTerm, {
          reqTerm: term,
          ok,
        });
      } else if (kind === "PreVoteResp") {
        if (dst.role === "follower" && pl.reqTerm === dst.prevoteTerm && pl.ok) {
          dst.prevotes.add(src);
          if (dst.prevotes.size >= QUORUM) {
            this._startElection(dst);
          }
        }
      } else if (kind === "RequestVoteReq") {
        this._handleRvReq(dst, src, term, pl.lidx, pl.lterm);
      } else if (kind === "RequestVoteResp") {
        if (term > dst.currentTerm) {
          this._stepDown(dst, term);
        } else if (dst.role === "candidate" && term === dst.currentTerm && pl.ok) {
          dst.votes.add(src);
          if (dst.votes.size >= QUORUM) {
            this._becomeLeader(dst);
          }
        }
      } else if (kind === "AppendEntriesReq") {
        this._handleAeReq(dst, src, term, pl);
      } else if (kind === "AppendEntriesResp") {
        this._handleAeResp(dst, src, term, pl);
      }
    }

    _handleRvReq(dst, src, term, lidx, lterm) {
      if (term > dst.currentTerm) {
        if (dst.role === "leader" && this.tick - dst.lastQuorumTick < PREVOTE_LEASE) {
          this.stats.unnecessary_stepdowns += 1;
          this._log(
            `${dst.nodeId} leader T${dst.currentTerm} disrupted by RV T${term} from ${src}`
          );
        }
        this._stepDown(dst, term);
      }
      const ok =
        term === dst.currentTerm &&
        (dst.votedFor === null || dst.votedFor === src) &&
        this._upToDate(lterm, lidx, dst);
      if (ok) {
        dst.votedFor = src;
        this._scheduleElection(dst);
      }
      this._send("RequestVoteResp", dst.nodeId, src, dst.currentTerm, { ok });
    }

    _handleAeReq(dst, src, term, pl) {
      const { pidx, pterm, entries, lcommit } = pl;
      if (term < dst.currentTerm) {
        this._aeReply(dst, src, false);
        return;
      }
      if (term > dst.currentTerm) {
        this._stepDown(dst, term);
      } else if (dst.role !== "follower") {
        dst.role = "follower";
      }
      dst.lastLeaderTick = this.tick;
      this._scheduleElection(dst);

      if (pidx > dst.log.length) {
        this._aeReply(dst, src, false, 0, dst.log.length + 1);
        return;
      }
      if (pidx > 0 && dst.log[pidx - 1].term !== pterm) {
        const bad = dst.log[pidx - 1].term;
        let cidx = pidx;
        while (cidx > 1 && dst.log[cidx - 2].term === bad) cidx -= 1;
        this._aeReply(dst, src, false, 0, cidx);
        return;
      }

      const changed = this._applyEntries(dst, pidx, entries);
      if (this.violated) return;
      if (changed !== null) {
        this._checkLogMatching(dst, changed);
        if (this.violated) return;
      }
      const midx = pidx + entries.length;
      if (midx <= dst.persistedLen) {
        if (lcommit > dst.commitIndex) {
          this._advanceNodeCommit(dst, Math.min(lcommit, midx));
        }
        this._aeReply(dst, src, true, midx, 0);
      } else {
        this._schedFsync(dst, midx, src, lcommit);
      }
    }

    _applyEntries(dst, pidx, entries) {
      let changed = null;
      for (let offset = 0; offset < entries.length; offset++) {
        const entry = entries[offset];
        const idx = pidx + 1 + offset;
        if (idx <= dst.log.length) {
          if (dst.log[idx - 1].term !== entry.term) {
            this._checkOverwrite(dst, idx, entry);
            if (this.violated) return changed;
            dst.log = dst.log.slice(0, idx - 1);
            dst.persistedLen = Math.min(dst.persistedLen, idx - 1);
            dst.log.push({ term: entry.term, cmd: entry.cmd });
            if (changed === null) changed = idx;
          }
        } else {
          dst.log.push({ term: entry.term, cmd: entry.cmd });
          if (changed === null) changed = idx;
        }
      }
      return changed;
    }

    _handleAeResp(dst, src, term, pl) {
      const { ok, m: midx, c: cidx } = pl;
      if (term > dst.currentTerm) {
        this._stepDown(dst, term);
        return;
      }
      if (dst.role !== "leader" || term !== dst.currentTerm) return;
      dst.peerAcks[src] = this.tick;
      dst.peerAcks[dst.nodeId] = this.tick;
      let fresh = 0;
      for (const k of Object.keys(dst.peerAcks)) {
        if (this.tick - dst.peerAcks[k] < PREVOTE_LEASE) fresh += 1;
      }
      if (fresh >= QUORUM) dst.lastQuorumTick = this.tick;

      if (ok) {
        dst.matchIndex[src] = Math.max(dst.matchIndex[src] || 0, midx);
        dst.nextIndex[src] = Math.max(dst.nextIndex[src] || 1, dst.matchIndex[src] + 1);
        this._tryAdvanceLeaderCommit(dst);
      } else {
        const cur = dst.nextIndex[src] || dst.log.length + 1;
        const nextVal = cidx > 0 ? Math.min(cur - 1, cidx) : cur - 1;
        dst.nextIndex[src] = Math.max(1, nextVal);
      }
    }

    _onWalFsync(meta) {
      const { nid, inc, tlen, eterm, replyTo, reqTerm, lc } = meta;
      const n = this.nodes[nid];
      if (
        !n.alive ||
        n.incarnation !== inc ||
        n.log.length < tlen ||
        n.log[tlen - 1].term !== eterm
      ) {
        return;
      }
      n.persistedLen = Math.max(n.persistedLen, tlen);
      if (replyTo === null) {
        if (n.role === "leader" && n.currentTerm === reqTerm) {
          this._tryAdvanceLeaderCommit(n);
        }
      } else if (n.currentTerm === reqTerm) {
        if (lc > n.commitIndex) {
          this._advanceNodeCommit(n, Math.min(lc, n.persistedLen));
        }
        this._aeReply(n, replyTo, true, tlen, 0);
      }
    }

    // -- Chaos Fault Injector ------------------------------------------------

    _onClientWrite() {
      const leaders = NODES.map((id) => this.nodes[id]).filter(
        (n) => n.alive && n.role === "leader"
      );
      if (leaders.length > 0) {
        const t = this.chaosRng.choice(leaders);
        this.cmdSeq += 1;
        this.stats.client_writes += 1;
        this._appendLeaderEntry(t, `k${this.cmdSeq}=v${t.currentTerm}`);
        if (leaders.length > 1 && this.chaosRng.random() < 0.6) {
          const other = leaders.find((n) => n.nodeId !== t.nodeId);
          if (other) {
            this.cmdSeq += 1;
            this.stats.client_writes += 1;
            this._appendLeaderEntry(other, `k${this.cmdSeq}=v${other.currentTerm}`);
          }
        }
      }
      this._sched(this.tick + this.chaosRng.randint(10, 20), "CHAOS_CLIENT");
    }

    _onChaosPartition() {
      if (this.partitionProb < 1.0 && this.chaosRng.random() >= this.partitionProb) {
        this._sched(this.tick + this.chaosRng.randint(45, 90), "CHAOS_PARTITION");
        return;
      }
      const leaders = NODES.filter(
        (id) => this.nodes[id].alive && this.nodes[id].role === "leader"
      );
      const roll = this.chaosRng.random();
      let minority;
      if (leaders.length > 0 && roll < 0.5) {
        const ldr = this.chaosRng.choice(leaders);
        const others = NODES.filter((id) => id !== ldr);
        minority = new Set([ldr, this.chaosRng.choice(others)]);
      } else if (roll < 0.85) {
        minority = new Set([this.chaosRng.choice(NODES)]);
      } else {
        minority = new Set(this.chaosRng.sample(NODES, 2));
      }
      const majority = new Set(NODES.filter((id) => !minority.has(id)));
      this.groups = [minority, majority];
      this.stats.partitions += 1;
      this._log(
        `PARTITION [${Array.from(minority).sort().join(",")}] | [${Array.from(majority).sort().join(",")}]`
      );
      const healAt = this.tick + this.chaosRng.randint(55, 105);
      this._sched(healAt, "CHAOS_HEAL");
      this._sched(healAt + this.chaosRng.randint(35, 75), "CHAOS_PARTITION");
    }

    _onChaosCrash() {
      const alive = NODES.map((id) => this.nodes[id]).filter((n) => n.alive);
      if (alive.length >= 4) {
        const leaders = alive.filter((n) => n.role === "leader");
        const useLdr = leaders.length > 0 && this.chaosRng.random() < 0.55;
        const victim = this.chaosRng.choice(useLdr ? leaders : alive);
        victim.alive = false;
        resetVolatile(victim);
        const torn = victim.log.length - victim.persistedLen;
        if (torn > 0) {
          victim.log = victim.log.slice(0, victim.persistedLen);
          this.stats.torn_writes += 1;
        }
        this.stats.crashes += 1;
        const note = torn > 0 ? ` (WAL torn_write dropped ${torn} unfsynced)` : "";
        this._log(`CRASH ${victim.nodeId} at T${victim.currentTerm}${note}`);
        const dt = this.chaosRng.randint(30, 65);
        this._sched(this.tick + dt, "CHAOS_RESTART", { nid: victim.nodeId });
      }
      this._sched(this.tick + this.chaosRng.randint(75, 140), "CHAOS_CRASH");
    }

    _onChaosRestart({ nid }) {
      const n = this.nodes[nid];
      n.alive = true;
      n.incarnation += 1;
      resetVolatile(n);
      this._log(`RESTART ${nid} (T${n.currentTerm}, persisted_len=${n.persistedLen})`);
      this._scheduleElection(n);
    }

    _onChaosHeal() {
      if (this.groups.length > 1) {
        this.groups = [new Set(NODES)];
        this._log("HEAL all nodes connected");
      }
    }

    run() {
      for (const nid of NODES) this._scheduleElection(this.nodes[nid]);
      this._sched(this.chaosRng.randint(12, 24), "CHAOS_CLIENT");
      this._sched(this.chaosRng.randint(50, 90), "CHAOS_PARTITION");
      this._sched(this.chaosRng.randint(70, 120), "CHAOS_CRASH");
      this._log(`INIT seed=${this.seed} bug=${this.bug} nodes=${NODES.join(",")}`);

      while (this.queue.length > 0 && !this.violated) {
        const ev = this.queue.pop();
        if (ev.at > this.maxTicks) break;
        this.tick = ev.at;
        this.stats.events_processed += 1;
        switch (ev.kind) {
          case "MSG":
            this._onMessage(ev.args);
            break;
          case "ELECTION_TIMEOUT":
            this._onElectionTimeout(ev.args);
            break;
          case "HEARTBEAT":
            this._onHeartbeat(ev.args);
            break;
          case "WAL_FSYNC":
            this._onWalFsync(ev.args);
            break;
          case "CHAOS_CLIENT":
            this._onClientWrite();
            break;
          case "CHAOS_PARTITION":
            this._onChaosPartition();
            break;
          case "CHAOS_HEAL":
            this._onChaosHeal();
            break;
          case "CHAOS_CRASH":
            this._onChaosCrash();
            break;
          case "CHAOS_RESTART":
            this._onChaosRestart(ev.args);
            break;
          default:
            break;
        }
      }

      if (!this.violated) {
        for (const nid of NODES) {
          this._checkLogMatching(this.nodes[nid], 1);
          if (this.violated) break;
        }
      }

      return {
        id: `browser-${this.bug}-seed-${this.seed}`,
        title: `浏览器实时仿真 (${this.bug}, seed=${this.seed})`,
        source: "browser",
        seed: this.seed,
        bug: this.bug,
        ticks: this.tick,
        violated: this.violated,
        violation_type: this.violationType,
        violation_detail: this.violationDetail,
        stats: Object.assign({}, this.stats),
        meta: {
          simulator: "mini-dst-js",
          version: "1.0",
          nodes: NODES.slice(),
          quorum: QUORUM,
          max_ticks: this.maxTicks,
          final_tick: this.tick,
        },
        steps: this.traceSteps,
        timeline: this.timeline,
      };
    }
  }

  function runSimulation(opts) {
    return new MiniDST(opts).run();
  }

  function hunt(opts) {
    const cfg = opts || {};
    const bug = cfg.bug || "no-current-term-commit";
    const maxSeeds = Number.isFinite(cfg.seeds) ? cfg.seeds : 150;
    const ticks = Number.isFinite(cfg.ticks) ? cfg.ticks : 2500;
    const dropRate = Number.isFinite(cfg.dropRate) ? cfg.dropRate : 0.06;
    const partitionProb = Number.isFinite(cfg.partitionProb) ? cfg.partitionProb : 1.0;

    for (let seed = 0; seed < maxSeeds; seed++) {
      const res = runSimulation({
        seed,
        ticks,
        bug,
        dropRate,
        partitionProb,
        recordTrace: false,
      });
      if (res.violated) {
        const traced = runSimulation({
          seed,
          ticks,
          bug,
          dropRate,
          partitionProb,
          recordTrace: true,
        });
        return {
          found: true,
          seedsScanned: seed + 1,
          result: traced,
        };
      }
      if (bug === "no-prevote" && res.stats.unnecessary_stepdowns > 0) {
        const base = runSimulation({
          seed,
          ticks,
          bug: "none",
          dropRate,
          partitionProb,
          recordTrace: false,
        });
        if (res.stats.max_term > base.stats.max_term) {
          const traced = runSimulation({
            seed,
            ticks,
            bug,
            dropRate,
            partitionProb,
            recordTrace: true,
          });
          traced.violated = true;
          traced.violation_type = "TermStorm";
          traced.violation_detail = {
            tick: traced.ticks,
            type: "TermStorm",
            max_term: res.stats.max_term,
            baseline_max_term: base.stats.max_term,
            unnecessary_stepdowns: res.stats.unnecessary_stepdowns,
          };
          return {
            found: true,
            seedsScanned: seed + 1,
            result: traced,
          };
        }
      }
    }
    return { found: false, seedsScanned: maxSeeds, result: null };
  }

  const api = {
    NODES,
    QUORUM,
    BUG_MODES,
    MiniDST,
    runSimulation,
    hunt,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.MiniDSTEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : window);
