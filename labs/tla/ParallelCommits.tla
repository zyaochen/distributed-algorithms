-------------------------- MODULE ParallelCommits --------------------------
\* Formal specification of CockroachDB Parallel Commits (DIST-13, SIGMOD 2020).
\*
\* A transaction coordinator concurrently dispatches two Write Intents (W1, W2)
\* to two Raft shards along with a STAGING transaction record embedding the
\* in-flight intent key list {"W1", "W2"}. Once all intents and the STAGING
\* record are ACKed, the coordinator returns COMMITTED to the client in 1 RTT
\* before asynchronously flipping STAGING -> COMMITTED.
\*
\* Two concurrent contending transactions (c1, c2) may race to recover an
\* orphaned STAGING record after coordinator failure, and shard readers check
\* that no partial (torn) transaction outcome ever becomes visible.
\*
\* Constant toggle:
\*   - RequireIntentRecoveryScan = TRUE  (Safe):
\*       After coordinator failure, any contender encountering a STAGING record
\*       must scan every listed intent. If all intents are persisted it promotes
\*       STAGING -> COMMITTED; if any intent is missing it places a PREVENTED
\*       tombstone on that shard (rejecting late RPCs) and flips STAGING -> ABORTED.
\*   - RequireIntentRecoveryScan = FALSE (Buggy):
\*       A contender encountering an unfinalized STAGING record skips the intent
\*       scan and blindly aborts it as timed-out, violating AtomicCommitSafety
\*       after a 1-RTT COMMITTED response.

EXTENDS Naturals, FiniteSets

CONSTANTS
    RequireIntentRecoveryScan   \* Guard: mandatory intent scan before resolving STAGING

Intents == {"W1", "W2"}
Contenders == {"c1", "c2"}

VARIABLES
    txnRecord,      \* {"NONE", "STAGING", "COMMITTED", "ABORTED"}
    intents,        \* [Intents -> {"NONE", "WRITTEN", "PREVENTED", "CLEANED"}]
    intentAcked,    \* [Intents -> BOOLEAN] (ACKs received by coordinator)
    stagingAcked,   \* BOOLEAN (STAGING record ACK received by coordinator)
    clientResult,   \* {"PENDING", "COMMITTED", "ABORTED"}
    coordAlive,     \* BOOLEAN
    recoveryScan,   \* [Contenders -> [Intents -> {"UNSCANNED", "FOUND", "MISSING"}]]
    visible         \* [Intents -> BOOLEAN] (resolved into visible MVCC data)

vars == <<txnRecord, intents, intentAcked, stagingAcked,
          clientResult, coordAlive, recoveryScan, visible>>

TypeOK ==
    /\ txnRecord \in {"NONE", "STAGING", "COMMITTED", "ABORTED"}
    /\ intents \in [Intents -> {"NONE", "WRITTEN", "PREVENTED", "CLEANED"}]
    /\ intentAcked \in [Intents -> BOOLEAN]
    /\ stagingAcked \in BOOLEAN
    /\ clientResult \in {"PENDING", "COMMITTED", "ABORTED"}
    /\ coordAlive \in BOOLEAN
    /\ recoveryScan \in [Contenders -> [Intents -> {"UNSCANNED", "FOUND", "MISSING"}]]
    /\ visible \in [Intents -> BOOLEAN]

Init ==
    /\ txnRecord = "NONE"
    /\ intents = [w \in Intents |-> "NONE"]
    /\ intentAcked = [w \in Intents |-> FALSE]
    /\ stagingAcked = FALSE
    /\ clientResult = "PENDING"
    /\ coordAlive = TRUE
    /\ recoveryScan = [c \in Contenders |-> [w \in Intents |-> "UNSCANNED"]]
    /\ visible = [w \in Intents |-> FALSE]

\* In-flight Write Intent RPC lands on shard w (rejected if PREVENTED tombstone exists).
PersistIntent(w) ==
    /\ intents[w] = "NONE"
    /\ txnRecord \in {"NONE", "STAGING"}
    /\ intents' = [intents EXCEPT ![w] = "WRITTEN"]
    /\ intentAcked' = IF coordAlive
                      THEN [intentAcked EXCEPT ![w] = TRUE]
                      ELSE intentAcked
    /\ UNCHANGED <<txnRecord, stagingAcked, clientResult, coordAlive, recoveryScan, visible>>

\* In-flight STAGING Transaction Record RPC lands on the transaction record shard.
PersistStagingRecord ==
    /\ txnRecord = "NONE"
    /\ txnRecord' = "STAGING"
    /\ stagingAcked' = IF coordAlive THEN TRUE ELSE stagingAcked
    /\ UNCHANGED <<intents, intentAcked, clientResult, coordAlive, recoveryScan, visible>>

\* 1-RTT optimistic commit: once STAGING and every listed Write Intent are ACKed,
\* the coordinator immediately returns COMMITTED to the client without waiting
\* for a second WAN RTT.
ClientCommit1RTT ==
    /\ coordAlive
    /\ clientResult = "PENDING"
    /\ stagingAcked
    /\ \A w \in Intents : intentAcked[w]
    /\ clientResult' = "COMMITTED"
    /\ UNCHANGED <<txnRecord, intents, intentAcked, stagingAcked, coordAlive, recoveryScan, visible>>

\* Asynchronous phase-2 finalization: coordinator flips STAGING -> COMMITTED in background.
CoordAsyncFinalize ==
    /\ coordAlive
    /\ clientResult = "COMMITTED"
    /\ txnRecord = "STAGING"
    /\ txnRecord' = "COMMITTED"
    /\ UNCHANGED <<intents, intentAcked, stagingAcked, clientResult, coordAlive, recoveryScan, visible>>

\* Coordinator aborts if any shard rejected a write intent (PREVENTED) or if
\* it explicitly aborts before STAGING is confirmed.
CoordAbort ==
    /\ coordAlive
    /\ clientResult = "PENDING"
    /\ ( \/ (\E w \in Intents : intents[w] = "PREVENTED")
         \/ txnRecord = "NONE" )
    /\ txnRecord' = "ABORTED"
    /\ clientResult' = "ABORTED"
    /\ UNCHANGED <<intents, intentAcked, stagingAcked, coordAlive, recoveryScan, visible>>

\* Coordinator observes an externally aborted txnRecord and returns ABORTED to client.
CoordObserveAborted ==
    /\ coordAlive
    /\ clientResult = "PENDING"
    /\ txnRecord = "ABORTED"
    /\ clientResult' = "ABORTED"
    /\ UNCHANGED <<txnRecord, intents, intentAcked, stagingAcked, coordAlive, recoveryScan, visible>>

\* Coordinator crashes (potentially right after returning 1-RTT COMMITTED to client,
\* before finishing async STAGING -> COMMITTED flip).
CoordinatorCrash ==
    /\ coordAlive
    /\ coordAlive' = FALSE
    /\ UNCHANGED <<txnRecord, intents, intentAcked, stagingAcked, clientResult, recoveryScan, visible>>

\* Safe recovery path (RequireIntentRecoveryScan = TRUE):
\* Contender c scans intent w listed in STAGING.in_flight_writes.
\* If w is absent, it atomically places a PREVENTED tombstone on shard w so a
\* delayed in-flight WriteIntent RPC cannot slip in afterward.
ContenderScanIntent(c, w) ==
    /\ RequireIntentRecoveryScan
    /\ ~coordAlive
    /\ txnRecord = "STAGING"
    /\ recoveryScan[c][w] = "UNSCANNED"
    /\ IF intents[w] = "WRITTEN"
       THEN /\ recoveryScan' = [recoveryScan EXCEPT ![c][w] = "FOUND"]
            /\ UNCHANGED intents
       ELSE /\ intents' = [intents EXCEPT ![w] = "PREVENTED"]
            /\ recoveryScan' = [recoveryScan EXCEPT ![c][w] = "MISSING"]
    /\ UNCHANGED <<txnRecord, intentAcked, stagingAcked, clientResult, coordAlive, visible>>

\* Safe recovery commit: contender c verified every listed intent is WRITTEN -> COMMITTED.
ContenderResolveCommit(c) ==
    /\ RequireIntentRecoveryScan
    /\ ~coordAlive
    /\ txnRecord = "STAGING"
    /\ \A w \in Intents : recoveryScan[c][w] = "FOUND"
    /\ txnRecord' = "COMMITTED"
    /\ UNCHANGED <<intents, intentAcked, stagingAcked, clientResult, coordAlive, recoveryScan, visible>>

\* Safe recovery abort: contender c verified at least one listed intent is MISSING/PREVENTED.
ContenderResolveAbort(c) ==
    /\ RequireIntentRecoveryScan
    /\ ~coordAlive
    /\ txnRecord = "STAGING"
    /\ \E w \in Intents : recoveryScan[c][w] = "MISSING"
    /\ txnRecord' = "ABORTED"
    /\ UNCHANGED <<intents, intentAcked, stagingAcked, clientResult, coordAlive, recoveryScan, visible>>

\* Buggy recovery path (RequireIntentRecoveryScan = FALSE):
\* Contender c treats an unfinalized STAGING record as timed-out/uncommitted
\* and flips it straight to ABORTED without scanning write intents.
ContenderBlindAbort(c) ==
    /\ ~RequireIntentRecoveryScan
    /\ ~coordAlive
    /\ txnRecord = "STAGING"
    /\ txnRecord' = "ABORTED"
    /\ UNCHANGED <<intents, intentAcked, stagingAcked, clientResult, coordAlive, recoveryScan, visible>>

\* Once txnRecord is explicitly COMMITTED, each shard resolves its intent into visible data.
ResolveIntentVisible(w) ==
    /\ txnRecord = "COMMITTED"
    /\ intents[w] = "WRITTEN"
    /\ ~visible[w]
    /\ visible' = [visible EXCEPT ![w] = TRUE]
    /\ UNCHANGED <<txnRecord, intents, intentAcked, stagingAcked, clientResult, coordAlive, recoveryScan>>

\* Once txnRecord is ABORTED, each shard cleans up any leftover write intent.
CleanupAbortedIntent(w) ==
    /\ txnRecord = "ABORTED"
    /\ intents[w] = "WRITTEN"
    /\ intents' = [intents EXCEPT ![w] = "CLEANED"]
    /\ UNCHANGED <<txnRecord, intentAcked, stagingAcked, clientResult, coordAlive, recoveryScan, visible>>

Next ==
    \/ \E w \in Intents : PersistIntent(w)
    \/ PersistStagingRecord
    \/ ClientCommit1RTT
    \/ CoordAsyncFinalize
    \/ CoordAbort
    \/ CoordObserveAborted
    \/ CoordinatorCrash
    \/ \E c \in Contenders, w \in Intents : ContenderScanIntent(c, w)
    \/ \E c \in Contenders : ContenderResolveCommit(c)
    \/ \E c \in Contenders : ContenderResolveAbort(c)
    \/ \E c \in Contenders : ContenderBlindAbort(c)
    \/ \E w \in Intents : ResolveIntentVisible(w)
    \/ \E w \in Intents : CleanupAbortedIntent(w)

Spec == Init /\ [][Next]_vars

\* Atomic Commit Safety:
\*   1. A transaction acknowledged as COMMITTED to the client is never rolled back to ABORTED.
\*   2. A transaction reported as ABORTED to the client never ends up COMMITTED.
\*   3. No write intent ever becomes visible unless the transaction record is COMMITTED.
\*   4. Committed visibility implies every write intent was durably written (no partial commit).
AtomicCommitSafety ==
    /\ ~(clientResult = "COMMITTED" /\ txnRecord = "ABORTED")
    /\ ~(clientResult = "ABORTED" /\ txnRecord = "COMMITTED")
    /\ (\A w \in Intents : visible[w] => txnRecord = "COMMITTED")
    /\ (\E w \in Intents : visible[w]) => (\A u \in Intents : intents[u] = "WRITTEN")

=============================================================================
