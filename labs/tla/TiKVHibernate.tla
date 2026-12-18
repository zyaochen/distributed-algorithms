--------------------------- MODULE TiKVHibernate ---------------------------
\* Formal specification of TiKV Hibernated Regions (DIST-07).
\*
\* Models a 3-node Multi-Raft Region where an idle Leader puts replicas into
\* hibernate mode (removing the Region from periodic Raftstore tick loops to
\* eliminate idle heartbeat traffic). Two industrial safety guards are toggled
\* via CONSTANTS:
\*   - RequireCaughtUp:  Leader may only hibernate once all replicas are alive
\*                       and caught up to the Leader's log length.
\*   - EnableStaleCheck: Background peer-stale-state-check wakes hibernated
\*                       Followers when the Leader crashes during quiescence.

EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxLog,             \* Maximum number of Raft log entries modeled
    MaxTerm,            \* Maximum Raft term modeled
    RequireCaughtUp,    \* Guard 1: require all peers caught up before hibernate
    EnableStaleCheck    \* Guard 2: enable peer-stale-state-check wakeup

Nodes == {"n1", "n2", "n3"}
Quorum == 2

VARIABLES
    role,               \* [Nodes -> {"Leader", "Follower"}]
    term,               \* [Nodes -> 1..MaxTerm]
    logLen,             \* [Nodes -> 0..MaxLog]
    commitIdx,          \* 0..MaxLog (global highest committed Raft log index)
    hibernated,         \* [Nodes -> BOOLEAN]
    alive,              \* [Nodes -> BOOLEAN]
    staleAlarm,         \* [Nodes -> BOOLEAN] (peer-stale-state-check fired)
    silentFreeze        \* BOOLEAN (dead leader undetected during quiescence)

vars == <<role, term, logLen, commitIdx, hibernated, alive, staleAlarm, silentFreeze>>

AliveNodes == {n \in Nodes : alive[n]}

AliveLeaders == {n \in Nodes : alive[n] /\ role[n] = "Leader"}

TypeOK ==
    /\ role \in [Nodes -> {"Leader", "Follower"}]
    /\ term \in [Nodes -> 1..MaxTerm]
    /\ logLen \in [Nodes -> 0..MaxLog]
    /\ commitIdx \in 0..MaxLog
    /\ hibernated \in [Nodes -> BOOLEAN]
    /\ alive \in [Nodes -> BOOLEAN]
    /\ staleAlarm \in [Nodes -> BOOLEAN]
    /\ silentFreeze \in BOOLEAN

Init ==
    /\ role = [n \in Nodes |-> IF n = "n1" THEN "Leader" ELSE "Follower"]
    /\ term = [n \in Nodes |-> 1]
    /\ logLen = [n \in Nodes |-> 0]
    /\ commitIdx = 0
    /\ hibernated = [n \in Nodes |-> FALSE]
    /\ alive = [n \in Nodes |-> TRUE]
    /\ staleAlarm = [n \in Nodes |-> FALSE]
    /\ silentFreeze = FALSE

\* An awake Leader accepts a client write and appends a new log entry.
\* Active traffic on the Region ensures all alive replicas stay awake.
ClientWrite(ldr) ==
    /\ alive[ldr]
    /\ role[ldr] = "Leader"
    /\ ~hibernated[ldr]
    /\ logLen[ldr] < MaxLog
    /\ logLen' = [logLen EXCEPT ![ldr] = @ + 1]
    /\ hibernated' = [n \in Nodes |-> FALSE]
    /\ staleAlarm' = [staleAlarm EXCEPT ![ldr] = FALSE]
    /\ UNCHANGED <<role, term, commitIdx, alive, silentFreeze>>

\* An awake Leader replicates one log entry to an alive Follower.
\* Receiving AppendEntries wakes the Follower and updates its term if behind.
ReplicateEntry(ldr, flw) ==
    /\ ldr # flw
    /\ alive[ldr] /\ alive[flw]
    /\ role[ldr] = "Leader"
    /\ ~hibernated[ldr]
    /\ term[flw] <= term[ldr]
    /\ logLen[flw] < logLen[ldr]
    /\ logLen' = [logLen EXCEPT ![flw] = @ + 1]
    /\ term' = [term EXCEPT ![flw] = term[ldr]]
    /\ role' = [role EXCEPT ![flw] = "Follower"]
    /\ hibernated' = [hibernated EXCEPT ![flw] = FALSE]
    /\ staleAlarm' = [staleAlarm EXCEPT ![flw] = FALSE]
    /\ UNCHANGED <<commitIdx, alive, silentFreeze>>

\* An awake Leader commits an index once a quorum of replicas holds the entry.
AdvanceCommit(ldr) ==
    /\ alive[ldr]
    /\ role[ldr] = "Leader"
    /\ ~hibernated[ldr]
    /\ commitIdx < logLen[ldr]
    /\ LET nextIdx == commitIdx + 1
           replicated == {n \in Nodes : logLen[n] >= nextIdx}
       IN  /\ Cardinality(replicated) >= Quorum
           /\ commitIdx' = nextIdx
    /\ UNCHANGED <<role, term, logLen, hibernated, alive, staleAlarm, silentFreeze>>

\* Idle Region enters Hibernated state: stops periodic Raft ticks on alive peers.
\* Guard 1 (RequireCaughtUp) forbids hibernating while any peer is down or lagging.
LeaderHibernate(ldr) ==
    /\ alive[ldr]
    /\ role[ldr] = "Leader"
    /\ ~hibernated[ldr]
    /\ commitIdx > 0
    /\ logLen[ldr] >= commitIdx
    /\ (RequireCaughtUp =>
            \A p \in Nodes : alive[p] /\ logLen[p] = logLen[ldr])
    /\ hibernated' = [n \in Nodes |-> alive[n]]
    /\ staleAlarm' = [n \in Nodes |-> FALSE]
    /\ UNCHANGED <<role, term, logLen, commitIdx, alive, silentFreeze>>

\* External traffic or client retry wakes all alive replicas out of hibernation.
ClientWake ==
    /\ \E n \in AliveNodes : hibernated[n]
    /\ hibernated' = [n \in Nodes |-> FALSE]
    /\ UNCHANGED <<role, term, logLen, commitIdx, alive, staleAlarm, silentFreeze>>

\* Single-node crash under Raft's f = 1 fault budget for a 3-node Region.
CrashNode(n) ==
    /\ alive[n]
    /\ Cardinality(AliveNodes) > Quorum
    /\ alive' = [alive EXCEPT ![n] = FALSE]
    /\ hibernated' = [hibernated EXCEPT ![n] = FALSE]
    /\ staleAlarm' = [staleAlarm EXCEPT ![n] = FALSE]
    /\ role' = [role EXCEPT ![n] = "Follower"]
    /\ UNCHANGED <<term, logLen, commitIdx, silentFreeze>>

\* Crashed node recovers with durable term and log intact, waking into Follower role.
RestartNode(n) ==
    /\ ~alive[n]
    /\ alive' = [alive EXCEPT ![n] = TRUE]
    /\ hibernated' = [hibernated EXCEPT ![n] = FALSE]
    /\ staleAlarm' = [staleAlarm EXCEPT ![n] = FALSE]
    /\ role' = [role EXCEPT ![n] = "Follower"]
    /\ UNCHANGED <<term, logLen, commitIdx, silentFreeze>>

\* One peer-stale-state-check-interval elapses while Leader is dead and all
\* surviving replicas are hibernated.
\* Guard 2 (EnableStaleCheck) raises staleAlarm and wakes Followers to re-elect;
\* without it, the Region silently stalls with stopped election timers.
StaleStateCheck ==
    /\ AliveLeaders = {}
    /\ Cardinality(AliveNodes) >= Quorum
    /\ \A n \in AliveNodes : hibernated[n]
    /\ IF EnableStaleCheck
       THEN /\ hibernated' = [n \in Nodes |-> FALSE]
            /\ staleAlarm' = [n \in Nodes |-> alive[n]]
            /\ UNCHANGED silentFreeze
       ELSE /\ silentFreeze' = TRUE
            /\ UNCHANGED <<hibernated, staleAlarm>>
    /\ UNCHANGED <<role, term, logLen, commitIdx, alive>>

\* An awake Follower wins a quorum election in a higher term if its log is at
\* least as up-to-date as every voter in the quorum.
\* The newly elected Leader immediately broadcasts initial AppendEntries,
\* waking all alive replicas in the Region.
ElectNewLeader(cand) ==
    /\ alive[cand]
    /\ ~hibernated[cand]
    /\ role[cand] = "Follower"
    /\ term[cand] < MaxTerm
    /\ LET newTerm == term[cand] + 1
       IN  \E Q \in SUBSET AliveNodes :
               /\ cand \in Q
               /\ Cardinality(Q) >= Quorum
               /\ \A p \in Q :
                      /\ ~hibernated[p]
                      /\ term[p] < newTerm
                      /\ logLen[cand] >= logLen[p]
               /\ term' = [n \in Nodes |-> IF n \in Q THEN newTerm ELSE term[n]]
               /\ role' = [n \in Nodes |->
                               IF n = cand THEN "Leader"
                               ELSE IF n \in Q THEN "Follower"
                               ELSE role[n]]
               /\ hibernated' = [n \in Nodes |-> FALSE]
               /\ staleAlarm' = [n \in Nodes |-> IF n \in Q THEN FALSE ELSE staleAlarm[n]]
    /\ UNCHANGED <<logLen, commitIdx, alive, silentFreeze>>

\* An alive node observing a strictly higher term steps down to awake Follower.
StepDown(n, hi) ==
    /\ alive[n] /\ alive[hi]
    /\ term[hi] > term[n]
    /\ term' = [term EXCEPT ![n] = term[hi]]
    /\ role' = [role EXCEPT ![n] = "Follower"]
    /\ hibernated' = [hibernated EXCEPT ![n] = FALSE]
    /\ staleAlarm' = [staleAlarm EXCEPT ![n] = FALSE]
    /\ UNCHANGED <<logLen, commitIdx, alive, silentFreeze>>

Next ==
    \/ \E n \in Nodes : ClientWrite(n)
    \/ \E ldr, flw \in Nodes : ReplicateEntry(ldr, flw)
    \/ \E n \in Nodes : AdvanceCommit(n)
    \/ \E n \in Nodes : LeaderHibernate(n)
    \/ ClientWake
    \/ \E n \in Nodes : CrashNode(n)
    \/ \E n \in Nodes : RestartNode(n)
    \/ StaleStateCheck
    \/ \E n \in Nodes : ElectNewLeader(n)
    \/ \E n, hi \in Nodes : StepDown(n, hi)

Spec == Init /\ [][Next]_vars

\* Standard Raft Election Safety: at most one Leader per term.
ElectionSafety ==
    \A a, b \in Nodes :
        (alive[a] /\ alive[b] /\ role[a] = "Leader" /\ role[b] = "Leader" /\ term[a] = term[b])
        => a = b

\* TiKV Hibernated Region Safety:
\*   1. The Region never enters a silent dead-leader freeze while a quorum lives.
\*   2. Whenever a Region with committed entries is hibernated, a quorum of alive
\*      replicas must hold every committed entry (no silent loss of redundancy
\*      or stranded lagging follower during quiescence).
HibernateSafety ==
    /\ ~silentFreeze
    /\ (\E n \in AliveNodes : hibernated[n] /\ commitIdx > 0) =>
           Cardinality({p \in AliveNodes : logLen[p] >= commitIdx}) >= Quorum

=============================================================================
