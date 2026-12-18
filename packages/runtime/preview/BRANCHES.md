# Branch and restore rehearsal

Run `node --test preview/branches.test.ts test/branches/workflow.test.ts test/restore.test.ts` from `packages/runtime` on Node 22.19+ with loopback enabled. The rehearsal boots the actual Worker, registry and SQLite owners. It restarts workerd after staging a replacement owner, simulates a delayed Pipeline roll, then feeds duplicate gzipped envelopes made from the local journal to the independent verifier. This is a local test. Hosted evidence must include the real inbox and cleanup receipt.

## Isolated preview

The opt-in pilot command is `node preview/pilot.ts --semantics branches`. To check the compact three-class deployment used for the hosted hour, run `node preview/pilot.ts --semantics branches-compact` in a separate trial. The compact trial uses a one-shard journal with checkpoints, one projector per space, four concurrent reads and overlapping publication. Its three projector allowances increase the marginal estimate to $0.39449. Cold release validation waits 60 seconds before the first read. Use a fresh synthetic preview with a dedicated inbox. Leave its queue consumer and scheduled reconciliation stopped. The rehearsal invokes the same public sync endpoint as other operators. Its first call sweeps the outbox. If the sink still lacks an interval, it waits 60 seconds and retries, with at most two more 15-second waits. Routine sync calls disable repair to avoid repeated sends during normal rolling. Restore uses the runtime's own repair path, which can produce duplicate versions.

```ts
const spaces = branchSpaces()
const result = await rehearseBranches(operator, spaces, journal, {
  reader,
  inbox: preview,
})
```

Create the definition with those exact spaces before deploying. Grant the operator write and operate on all three scopes. Grant the reader only `spaces[0]`, with write and operate disabled. The async journal receives a stage name and private evidence. Await durable persistence before returning. A missing reader omits negative access checks. A missing inbox omits the independent file proof. Use both for acceptance.

The fixture uses two owners each in `main/control`, `review/B` and `review/C`, one replacement owner and one registry. The local run made 230 client calls and 16 mutation attempts. Allow additional calls for sink polling and transport retries. The separate hosted pilot caps client calls at 300, mutation attempts at 50, request bodies at 10 MiB and the trial at 15 minutes. Its eight-object duration allowance yields a total estimated marginal envelope of $0.39017 at the rates in [pilot.ts](pilot.ts). This is a planning estimate. A failed assertion or budget overrun rejects the run.

## Evidence and recovery

1. The fork copies an immutable two-owner cut while live changes. B replaces two links and deletes the other owner's record. C keeps a colliding ID and a URL whose path only shares a string prefix. An unresolved three-way conflict must fail.
2. The resolution takes B's edit. The test discards the first successful promotion reply and resubmits the serialized plan. The receipt must match exactly. Undo writes compensating commands. Other readers can observe intermediate commits across owners.
3. Before fencing, the journal saves the full original histories, expected live head and promoted commit. Only the edited owner rolls back to the promoted cut. The other owner keeps its undo. During an incomplete restore, default reads must fail and the old explicit cut must stay readable. After an interruption, use `await resumeRestore(operator, live, request)` with the exact values from **restore requested**. A changed head or archive requires investigation. Starting the whole fixture again on populated spaces will fail.
4. The old generation must reject a write. The identical command at the new generation commits once and returns the same receipt on retry. The verifier checks the retired archive hash against the complete original log, the new route, per-epoch telemetry, all four progress positions and zero pending changes.
5. After advancing the replacement, the verifier checks nine historical cuts against explicit business expectations and independently replayed owner logs. The 82 queries include tombstones, both graph directions, exact targets, whole-segment paths, domains, points and typed equality. The raw inbox audit requires all 12 original versions and all four replacement versions, including the three restore rows. Duplicates are counted separately.

Keep the pilot evidence private. The preview controller tears down only the trial's resources. If teardown is interrupted, use `node preview/cloud.ts --cleanup --semantics <receipt>` with its controller receipt and verify the recorded cleanup.
