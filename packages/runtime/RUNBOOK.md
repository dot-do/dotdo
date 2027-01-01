# Runtime operations

Use disposable synthetic data. The only hosted target here is **Semantics.dev**. Keep production traffic, existing fixtures, public datasets and package registries untouched. For a local smoke test, use the [README](README.md). For a hosted trial, first read [preview lifecycle](#private-semanticsdev-preview).

## Local install and verification

Start at the `dotdo` repository root. Initialize its pinned `primitives` submodule in a clean checkout. Record both revisions. Use Node 22.19+ with native TypeScript, git, tar, pnpm, npm, populated offline caches and local loopback. The acceptance script builds committed revisions in temporary directories and prints a private receipt path. Check `verified:true` and both revision IDs. Dirty files are excluded.

```sh
git rev-parse HEAD
git submodule update --init -- primitives
git -C primitives rev-parse HEAD
node poc/mutation-parquet/handoff/accept.ts
```

For an editable local installation, use the package lock in `packages/runtime`. `npm ci` replaces that package's installed dependencies. The following builds the submodule dependencies first. If a cache is cold, populate it from the approved package source using the same lockfiles and install commands without `--offline`.

```sh
(
  cd primitives &&
  pnpm --filter primitives --filter digital-objects --filter ai-database... install --frozen-lockfile --offline --ignore-scripts &&
  pnpm -r --filter ai-database... exec tsc -p tsconfig.json
) &&
cd packages/runtime &&
npm ci --offline --no-audit --no-fund &&
npm run typecheck &&
npm run build &&
npm test
```

Run all remaining commands from `packages/runtime`. These targeted checks exercise workerd restart, authorization, lost replies, publication, rollback, transport failures, branch conflicts and generation recovery. They need no account access.

```sh
node --test --test-concurrency=2 test/cli.test.ts test/replay.test.ts test/restore.test.ts test/branches/*.test.ts test/advance.test.ts test/direct.test.ts test/journal.test.ts test/sealed.test.ts preview/branches.test.ts test/batch.test.ts test/reserve.test.ts test/telemetry.test.ts test/authorization.test.ts test/review/*.test.ts
```

`node dist/cli.js dev` binds to `127.0.0.1` on port 8787 by default. `--port 0` selects an available port. `--definition spaces.ts` imports a trusted TypeScript module exporting a default `Space[]`. The CLI grants one developer full access to those spaces for 24 hours. Keep `--dir` private. New directories use mode 0700 and `dev.json` uses 0600. Restart to renew. `status` and `sync` use the same directory and a running server.

By default the CLI runs strict sync with checkpoint intake, waiting `--interval` milliseconds after each cycle (100–60,000, default 1,000). A failed space logs its namespace, branch and variant. Automatic publication continues with the next configured space. `--pause-projection` stops that loop. Alarms can still deliver. Stop with Ctrl-C or SIGTERM and wait for exit. Use one process per directory.

The [four-worker result](bench/LATENCY.md#three-four-worker-comparisons) uses the local benchmark driver. The default CLI does not initiate receipt-triggered journal publication. Setting `DOTDO_ARCHIVE_LANES=4` changes only the local inventory step. Revert by stopping the process cleanly and restarting with that variable unset. See [descriptor limits and resource costs](bench/ARCHIVE-LANES.md).

## Authority and command replay

The [gateway](src/worker.ts) requires authenticated JSON POSTs. The [typed client](src/client.ts) refuses redirects and times out after 30 seconds. Requests are limited to 512 KiB. Server configuration determines identity, expiry, grants and routing. Each scope is an exact tenant, environment, namespace, branch and variant. One ungranted scope rejects a whole query or session. Register 1–100 unique owners and preserve their order. `strict` requires one owner. Use `writer(space,type,id)` for routing.

| Grant in scope | Access |
|---|---|
| Read | Owner `get`, `links`, `history` and `status`, published queries and pinned sessions. History includes raw documents, tombstones, actors and session identifiers. Limit access accordingly. |
| `write` | Mutate an owned record. `Definition.batch:true` additionally enables same-owner batches. |
| `operate` | Sync, advance, measure, change read pins, inspect inventory and sample telemetry. |
| Both | Restore a generation. Applying branch plans requires read access to all input cuts and write and operator access to the target. |

Before sending a write, privately persist the owner, generation and complete command. Each new command can require `expected` (the last version of that typed record, including a tombstone, or `'0'` for absence) and `expectedHead` (the exact owner head). Treat positions as decimal strings and compare with `BigInt`.

- On a lost response, timeout or ambiguous server failure, repeat `owner.mutate(command, generation)` with the same actor, payload, guards, `act`, `key` and `step`. A renewed session is allowed. The owner looks up either action-step or key-step before checking current guards. Verify the original receipt, digest and result. Changing the intent under either identity yields `idempotency_conflict`.
- On a version or head conflict, read the current owner and reconsider the decision. A new business decision needs a new identity. On `stale_generation`, first reconcile the old action as described under [restore](#generation-restore). Omitting generation uses `expectedHead.gen` or 1.
- An older SQLite owner can report `reservation_migration_pending`. An authorized retry migrates up to 64 versions and receipts, stopping before 1 MiB except for one larger record alone. Replay the identical command within the trial budget. Stop on `reservation_history_gap`, `order_conflict` or `reservation_conflict` and reconcile the record. Claims survive an unlink, deletion and recreation. The `next` counter must respect the issued print floor and advance for new claims. Inconsistent historical counters can block further sales or data changes to that record.
- `owner.mutateBatch(commands, generation)` takes 1–64 commands in one SQLite transaction. The owner checks 512 KiB including injected identities and 1 MiB of new versions plus receipts. Replay the same ordered batch. Never automatically split a failed atomic request into independent writes. Resolve outstanding requests before disabling batching. See [batch tests and limits](bench/BATCH.md).

## Audit, backlog and delivery

Check `await client.owner(scope, owner).status()` for every owner. `committed` is the SQLite head, `delivered` records send acknowledgement, `audited` records verified sink coverage and `published` records projection coverage. `pending` is the distance from committed to the smaller of audited and published. At 10,000 pending, `backlog_full` blocks new changes. Pause admission on increasing pending age or sustained debt. Owners retain their journals after acknowledgement.

| Operation | Meaning |
|---|---|
| `client.sync(scope, options)` | Freeze each owner head, sweep outboxes and verify the actual archive through the requested vector. Return a pin or fail. Repair defaults on. Concurrent writes may need a later sync. |
| `client.measureSync(scope, options)` | Same strict behavior, returns `{pin,meter}`. |
| `client.advance(scope, options)` | Return `{pin,meter}` for a potentially shorter contiguous prefix per owner. Check boundaries against SQLite. Client defaults to `repair:false`. Use `atLeast` to require individual receipts. |

Choose delivery once per isolated trial in [Definition](src/definition.ts). These settings are Worker configuration. The local CLI exposes only the space list.

- **Full** sends complete versions to the local checksummed NDJSON archive or through a private Pipelines binding to `inbox/`. The default scan reads all files. Optional `intake:'checkpoint'` skips validated files only with matching prior commit, routes and inventory signatures. Local inventory rehashes bytes. Files containing future rows are revisited.
- **Direct** also stores `direct/<sha>.ndjson`. Operator advance can publish from this copy. It grants no audit credit. Strict sync, restore, cron and queue reconciliation still require the primary sink. Stop using advance and drain via strict sync before retiring this experiment.
- **Journal** serves operator advance from the owner journal after proving the last published prefix. Each pass reads up to four owners concurrently, at most `min(128, ceil(2048 / ownerCount))` versions and 2 MiB of row JSON per owner, and 16 MiB of pages overall. A plain advance skips the delivery sweep and grants only publication credit. Keep alarms and strict sync active to deliver and verify full records. With `intake:'checkpoint'`, calling `advance(scope,{managed:true})` checks both versions of the overlapping intervals. The checkpoint records a separate audited vector under its own key. The public head can be ahead of that vector. Verify every managed acknowledgement before declaring a drain. See the [restart and paging test](test/journal.test.ts).
- **Sealed** stores private contiguous `segments/<sha>.ndjson` and sends notices. A verified notice and matching segment are both required. Use a dedicated stream without the local archive. Checkpoint intake is available with full and journal transport. Direct and sealed transports require scan intake. To revert, preserve all data and replay retained versions into a separate full-record sink and projection. Compare exact cuts before switching readers. Never mix payloads. See [sealed recovery](bench/SEALED.md).

### When progress stalls

1. Record scope, route, all four positions, pending count and oldest pending age. Capture the last verified pin and `client.inventory(scope)`. Check grant expiry, any active recovery, delivery errors and archive capacity. An owner arms its delivery alarm before writing, normally sweeps 100 versions, and retries failures six times with backoff up to 60 seconds. An operator sync can wake it after that.
2. Allow the current sink roll to finish. Sweep with `await client.sync(scope, {repair:false})`. A missing middle, entire owner or final interval can cause `unavailable: missing sink intervals` even after a successful send. Page `owner.history(after, limit)` from exclusive position `'0'` with a requested limit of 1–1,000 rows. Each history or delivery page admits at most 2 MiB of serialized versions including array delimiters. Continue from the last returned sequence even on a short page. Verify exact route, contiguous positions and hashes through the recorded head.
3. For a genuine gap run `await client.sync(scope, {repair:true})`. Each pass resends up to eight intervals of at most 100 rows. Local repair rescans immediately. Hosted repair can still report missing intervals. Wait for the next roll and poll with repair off before requesting another resend. Equal duplicates cost work. Conflicting digests, malformed data or missing referenced segments require investigation. Stop the trial and preserve the offending bytes and verified root. There is no automatic conflict repair.
4. In the acceptance preview, only `inbox/` notifications wake the queue consumer. It reconciles the configured spaces without repair. The minute cron requests repair. While attached, the consumer uses batches of 10, concurrency one, two retries and a five-second retry delay. Repeated failures can reach the dead-letter queue (DLQ). Record available failure details before teardown. There is no built-in DLQ inspector or replay command. Recover from the owner journal using steps 2–3. An empty queue cannot establish coverage.
5. After drain, stop writes and require matching committed, delivered, audited and published positions and digests, zero pending and correct pinned point, predicate and both graph answers. Verify the actual sink against independent history. Retry sync after a concurrent publication or incomplete acknowledgement. Keep failed trials in the evidence log.

Per scan, allow 32,768 positions per owner beyond the verified checkpoint and 16 MiB of decoded files. Local inventory admits 8,192 files and reads groups of 32. Hosted scan admits 512 files, up to 8 MiB stored each. Hosted checkpoint can list 1,000 and read at most 512 uncached files. Direct admits 512 objects totaling 16 MiB. Sealed adds at most 512 segment reads, 16 MiB and 32,768 expanded rows including duplicates, with 4,096 rows and 8 MiB per segment. Stop before these limits. Compaction does not trim the intake log. See [projection budgets](src/projection/README.md).

## Admission by read path

Use these boundaries only for a disposable preview. They are trial assumptions, without a production SLA. Record the approved namespace, selected query kinds, compatible pin, roster, workload and freshness limits before making any scope readable.

| Read | Requirement |
|---|---|
| Balance, print count or transactional decision | Use the authenticated owner on the live route. No staleness allowed. If it is fenced, behind the external floor or unavailable, stop. A pinned view of one remaining print can coexist with a current balance of zero. |
| Point, typed equality, outgoing or incoming on the projected head | Require all authorized rows at one complete pinned vector. The entire six-reply group must meet p99 ≤2.5 s locally or ≤45 s hosted. Maximum pending ≤5 s locally or ≤90 s hosted, including independent sink confirmation. Use `atLeast` for receipt coverage. The test charges the last reply to the group and does not provide separate per-kind SLA estimates. |
| Explicit historical or rollback read | Require exact content at the requested commit under the current grant. Mixing grants, failing a required position or missing any necessary fragment must return an error. The selected commit can be arbitrarily old. Show the selected pin and keep it out of business decisions. |

These timing limits apply to the [sustained protocol](bench/PROTOCOL.md). The topology matrix and mixed-fault drill have separate budgets. Gate a cutover on strict drain, proof of full outgoing and incoming coverage, independent raw sink replay, verified absence of unauthorized rows and passing freshness observations. Roll back the affected read kind on the first discrepancy. Never bypass a required receipt to clear an error.

Keep long-running stress namespaces disposable. A 3,600-position owner cannot be replaced by the current live restore procedure. With H19’s 327 hosted rolls a small neighbor has room for at most 37 replacement versions before byte limits. The file preflight reserves five rolls per replacement within a 512-file cold scan. Separate the [offline projection rebuild](bench/PAGED-RECOVERY.md), receipt export and [bounded writable restore](#generation-restore) when deciding whether a scope can stay open.

## Read rollback

For each scope and query kind (`point`, `where`, `outgoing`, `incoming`), record the current flag and a known-good pin privately. Check that pin with an explicit `asOf` query and compare with owner history at that cut. For example, with no existing override and a previously verified `previous` pin, run the following with an operator client.

```ts
const query = {kind:'incoming' as const, target:'gallery:main'}
await client.setReadPin(scope, query.kind, previous.commit, null)
const during = await client.query([scope], query)
if (during.pins[0].commit !== previous.commit) throw Error('unexpected rollback pin')
```

Logging and publication continue. `atLeast` beyond the rollback cut must fail. Explicit `asOf` reads, including sessions, bypass the default. Compare the latest strict sync pin with independent history before clearing the flag. Then check a recent covered receipt.

```ts
await client.setReadPin(scope, query.kind, null, previous.commit)
await client.query([scope], query, {atLeast:[receipt]})
```

The last argument is the expected flag, including when replacing an override. After a lost response or `flag_conflict`, call `await operator.readPins(scope)` with your operator client. Read back the affected flag before retrying or clearing it. A null value means there is no override for that kind. Coordinate changes with other operators. A matching current head alone cannot prove an override is cleared. Keep the operator log. Clear flags before a generation restore.

## Branch promotion and undo

Use [the branch client](src/branches.ts) and [worked rehearsal](preview/BRANCHES.md). Preconfigure distinct branches or variants with the same tenant, environment and namespace. Persist each JSON plan privately **before** `applyPlan(client, plan)` and save its returned plan, receipts and pin.

1. `planFork(client, sourcePin, emptyTarget)` copies live records and links into an empty scope. A hidden historical `reservedBy` claim prevents a fork with `reservation_claim_requires_history`. Retain the applied fork as the common ancestor.
2. `planMerge(client, fork, editedPin, liveSpace, livePin)` computes a three-way promotion. Inspect conflicts and supply explicit `{type,id,take:'source'}` or `take:'target'` decisions in the final resolution array. Reapply planning before mutation. Merge and undo refuse changes to reservation-protected records.
3. Each owner command commits independently. `BranchInterrupted.confirmed` gives a lower bound. On a dropped reply, restart or sink lag, reapply the exact saved plan with the same actor to recover receipts. If another writer changed the head, sync, compare actual histories and replan. Do not blindly compensate another writer's edit.
4. `planUndo(client, promotion)` proposes guarded compensating writes against the promoted head. Apply it like any other plan. Verify both directions of the graph at the new and old pins and check unaffected variants.

## Export an owner's recovery evidence

Use a private operator machine with Node 22.19+ and a private, access-controlled filesystem supporting hard links and directory sync. Connections require both write and operate grants on this space. Supply an independently captured owner head on the current incarnation. An audited historical head on that same route also works. Use an authenticated HTTPS origin for hosted recovery.

```ts
import { exportRecovery, verifyRecovery } from '@dotdo/runtime/recovery'

const status = await client.owner(scope, owner).status()
const seal = await exportRecovery(url, operatorToken, status.committed, newFile)
await verifyRecovery(newFile, seal)
```

Preserve the returned seal in a separate trusted store, anchored to the audited source position. Protect the file like the primary data and never commit it. The export contains canonical versions with actor and session metadata, the original keys, input hashes and receipt results. It excludes bearer tokens. Retain original command inputs independently to verify the input hashes. A journal digest alone cannot distinguish a lost reservation result from a generic record update with the same resulting data. To reconcile a disputed action use `const receipt = await verifyRecovery(newFile, seal, originalIntent)` with the original command including the authenticated actor and excluding the session. This checks the original input hash, result kind, order and position. A missing command or mismatched intent is an error. An untrusted replacement of both file and seal cannot be detected by their checksums alone.

Pages carry up to 100 positions with a 2 MiB source payload bound. The file is limited to 512 MiB. The tool verifies contiguous versions, route, result shape, page hash and terminal digest, flushes and rereads the new file, then links it without replacing any existing file. Interrupted exports may leave a private temporary file. A failure after linking requires inspection of the new path. Never use a file with no trusted seal for automatic recovery. The operator can reconcile a missing reply against the exact position, then safely retry the original command on its original generation. This export is evidence for reconciliation. It does not install a replacement owner or replay external effects.

## Generation restore

This is a bounded logical rollback of **one owner**. Other owners keep their current histories. A read pin alone is sufficient for a query rollback.

1. Follow the [shared archive procedure](#shared-archive-check-before-a-generation-change) and pause writes and external fulfillment across every scope using that archive. Reconcile sales, payments and other irreversible effects with the external system of record, including commands with lost replies. Inventory receipt IDs, action keys, external IDs and the suffix the request would discard. An inequivalent ordered history of `reservedBy` additions, including the record data at each claim, fails with `reservation_requires_reconciliation`. Never reissue a sold item or repeat a payment because the projected state looks older.
2. Clear all read flags. Strictly sync. Require the current committed, audited and published heads to agree. Record current and target pins, histories and receipts in private storage. Both owner cuts admit at most 1,000 versions. The current archive and the estimated replacement with its new action and session IDs must each fit 2 MiB. A [preflight rejection](test/review/restore-pages.test.ts) returns `restore_budget` before fencing. Existing interrupted jobs can resume a staged prefix across multiple pages within a 4 MiB read limit.
3. Save `request = {owner, commit:target.commit, expected:status.committed}` before `await client.restore(scope, request)`. The runtime validates the target and checks the entire selected history against the current reservation rules before recording an intent. On a legacy counter conflict preserve the original log and reconcile offline. If a prior release already fenced an incompatible timeline, keep the scope closed for operator recovery. For a valid prefix the runtime archives the entire current log including the discarded suffix under `recovery/<sha>.json` and registers an intent. It fences the exact old head, increments generation and epoch, replays the prefix into a new physical owner under `system:restore`, audits and compacts, compares logical rows, tombstones and both edge directions, then rechecks the archives before activation.
4. On interruption inspect `await client.inventory(scope)`. During `prepared`, `fenced`, `staged` or `published` the scope blocks normal owner access, sync and default queries. Older explicit pins remain readable. Wait out sink lag and resubmit the **identical** request even after a lost fence reply. An active retry can return the prior result while its route is current. A definitively refused fence can drop the intent. Recheck inventory and heads before replanning. Once fenced there is no automatic rollback to the old physical owner. Stop on corrupt archives or inconsistent state. Never bypass the registry.
5. Verify the new route, retired archive hash, all progress positions, restored logical state and untouched neighbors. Recreate clients that cache generations. Use the active generation for new commands and verify that stale writes fail. The restored prefix has new receipts. Match discarded actions to external outcomes and log unresolved cases. Obtain separate approval for any compensating business action before resuming fulfillment.

### Shared archive check before a generation change

A new generation invalidates the scope's checkpoint. Even a small replacement can require a full scan of a shared inbox. **Use an exclusive maintenance window across all namespaces sharing that archive.** Pause writes, fulfillment, concurrent restores, queue consumers and scheduled reconciliation. Have an authorized operator for each scope drain its owners through strict sync. Wait for outstanding deliveries and retries to settle. Keep the window exclusive through activation.

The [read-only projection check](src/restore-projection.ts) needs both the current tip and the selected pin. An older pin can be readable while the current projection has lost a file needed for compaction. Require a current published vector identical to the drained roster, no active rollback overrides, valid receipt proof and readable documents, outgoing and incoming relationships including tombstones. The probes share a limit of 900 reads and 32 MiB. On any error, preserve the original writer and repair the projection separately before retrying. Validation cannot prevent later storage damage or guarantee that newly serialized compacted fragments fit every byte limit.

Before registering a recovery intent, the Worker checks that registered owners are drained, scans the primary archive without checkpoint skips, verifies current chains for the recovering roster and rechecks the inventory and owner positions. These checks cannot lock external producers or prevent late deliveries. Operators with a limited grant receive no foreign payloads or object names.

- On `restore_requires_drain`, reconcile outstanding work across the shared archive. On `restore_archive_unavailable`, check for changing inventory, malformed files, missing intervals or conflicting rows. Preserve all copies. Rebuild missing intervals from a healthy owner's journal with strict sync and verify the exact digests. If an earlier recovery archive is missing, recover the immutable object from a checked backup with its original SHA-256 before retrying.
- The retiring owner alone can substitute a new immutable recovery archive of its complete journal for an absent old inbox object, after matching the previously audited head and rechecking the archive. A conflicting present copy still blocks recovery. Neighboring owners need their own verified primary files. This exception never advances the managed watermark or grants credit for delivery.
- On `restore_archive_budget`, keep the original writer and history. A cold pass must fit the [intake limits](#when-progress-stalls), including 32,768 positions per owner in the recovering scope and 16 MiB decoded across all scopes. Allow up to 8,192 local files or 512 hosted rolls. Sealed segments have a separate 512-object, 16 MiB and 32,768-row budget.
- The [preflight](src/restore-archive.ts) budgets a file per replacement version per delivery, counting a sweep and one local repair or four hosted repair passes. It includes wrapper bytes for managed delivery and reserves 2 KiB per sealed notice. The provider's future roll boundaries are unknown. The conservative hosted allowance admits at most `floor((512 - existing rolls) / 5)` replacement versions, capped at 102. This additional restriction does not apply locally. Neither allowance bounds arbitrary duplication. Wait for each managed roll before resubmitting a hosted request. Stop automatic retries after four repair passes.
- The [compact hour](../../poc/mutation-parquet/handoff/evidence/window-h19.json) had 327 rolls and 3,600 owner versions. The replay verified the projection from an empty index. This owner is too large for the live writable restore limit of 1,000. With 327 rolls the file allowance alone leaves room for up to 37 versions on a small neighbor, subject to the other checks.
- If the cold scan cannot fit, leave the original route active. Preserve a consistent backup. Plan an isolated offline migration with enough verified replay capacity, then recheck every owner and retained cut before any handoff. If a fence already exists, keep writes closed and resume only the recorded job once capacity and integrity are restored. Never delete archive files to pass the check.

See the [shared archive regression tests](test/review/restore-archive.test.ts).

## Storage loss and retention

Keep the roster and definition, `do/` (owners **and** registry), `archive/` and `r2/` together in a consistent private backup after stopping the process. Keep independent receipts, command identities and verified pin hashes outside the backup. Exclude local session credentials. Test recovery on a separate isolated copy before accepting writes.

- **One reverted owner image.** The independent registry records `committedFloor` and `publishedFloor` per epoch. An older or divergent owner must prove the digest at the committed position. On `owner_rollback` or an unexpected fence, freeze writes. Preserve both copies and compare the registry, external receipts, audited files and chain. Recover the intact matching owner with the current registry. If no such journal exists, keep the scope closed. Logical restore requires a healthy, audited current owner.
- **One reverted index.** A default query can fail with `unavailable: stale projection` or `fenced` while an explicit retained pin still works. Check the owner vector and registry. With intact sources, retry strict sync and validate every head and historical dependency. Test an isolated rebuild from verified history as in [replay](test/replay.test.ts). A fresh current index cannot recreate all historical commits, active flags or missing recovery archives.
- **Multiple reverted stores.** Reverting the registry together with an owner can remove the independent evidence needed to detect rollback. Compare against externally retained receipts and reconcile all effects before trusting any restored image. There is no automated disaster recovery for that failure. See [storage fault tests](test/review/fences.test.ts).

Preserve old physical owners, recovery archives, receipts, file inventories, proof pages, prior heads and referenced fragments for every retained cut. There is no runtime garbage collector or guaranteed backup window. Never remove files to get below a scan cap. The disposable hosted trial destroys its own stores at teardown. Capture necessary synthetic evidence first.

## Private Semantics.dev preview

Only the commands below explicitly marked `--semantics` use account access. Use the existing `session()` and `credentials()` helpers and `access()` for optional analytics. Never paste credential values, copy environment files, print helper returns or store raw API responses in evidence. Keep receipts private. The Worker has a reachable HTTPS workers.dev hostname with expiring grants and must return 403 to an anonymous query. The ingestion stream is binding-only. Test faults are enabled only in isolated fixtures.

1. Check the inventory, account, permissions and any partial results before provisioning. Save the baseline. Preserve unrelated assets including the existing Iceberg research fixture. Select one bounded scenario. These examples run the inventory and the acceptance scenario.

   ```sh
   node ../../poc/mutation-parquet/handoff/inventory.ts --semantics
   node preview/pilot.ts --semantics acceptance
   ```

2. The [pilot](preview/pilot.ts) creates a fresh random identity and [controller](preview/cloud.ts) inventory per trial. `acceptance` exercises denial, lost replies, forced owner restart, queue start/stop and rollback. Restart requires both operator and write grants in a test deployment and interrupts in-flight owner requests. `branches` runs promotion and restore. Branches and screens use operator reconciliation. The sink requests a 10-second roll. Actual visibility can take longer.

   Each screen offers 20 changes at 2/s. `series` runs `control`, `direct`, `sealed`. `compare` runs `control`, `journal`, `compact`. Each group reuses one compiled bundle with separate resource budgets per trial. `compact` combines journal advance, one source shard, read width four and six probes in one pinned session. Run any screen individually or choose `checkpoint` for the optional intake optimization.
3. Each pilot grants 15 minutes, 300 client requests including retries, 50 `/mutate` attempts and 10 MiB of request bodies. Successful query responses report bucket reads. The pilot stops if their running total exceeds 20,000. The controller allows 500 calls before cleanup and 1,400 cumulatively including teardown. It checks 8 MiB per object and 64 MiB total while streaming reads. The modeled marginal estimate must be under $1 per pilot. It cannot cap billing or background service work. Stop increasing load on failures, rising age or incomplete accounting.
4. Save the printed pilot evidence path and controller receipt path. Ctrl-C or SIGTERM requests cancellation. Wait for cleanup in `finally`. Check `verified`, empty `failures` and successful `cleanup` entries for all created resources, including notification, consumer, cron, Worker, SQLite namespaces, stream, sink, pipeline, both queues and bucket as applicable. Check the scenario's assertions and each bounded screen's `result.pass` separately. A verified teardown can accompany a failed workload.
5. If interrupted, set `CONTROLLER_RECEIPT` to the exact original `dotdo-preview-<seed>.json` path printed by the controller. Resume only that incomplete trial. Compare the final inventory with the baseline.

   ```sh
   node preview/cloud.ts --cleanup --semantics "$CONTROLLER_RECEIPT"
   node ../../poc/mutation-parquet/handoff/inventory.ts --semantics
   ```

   A mismatched identity, unexpected object prefix, more than 600 objects, exhausted request budget or unverifiable deletion needs investigation. Record remaining assets by owned identity and keep the receipt. Do not bypass guards or bulk-delete by prefix. Expiry alone leaves resources in place.

For the compact build, run the [branch rehearsal](preview/BRANCHES.md) and [read rollback](preview/ROLLBACK.md) separately with `branches-compact` and `acceptance-compact`. Match the Worker digest and configuration to the compact admission. Confirm cleanup before starting the next profile.

For separate two-minute and hourly profiles, follow [the hosted window procedure](preview/ENDURANCE.md). Those profiles use different grant, request and exact-key cleanup limits. The local [receipt-triggered trial](TRIGGER.md) and [clock rules](bench/PROTOCOL.md#timing-and-interpretation) use the same strict drain. See [the current release record](../../poc/mutation-parquet/handoff/RELEASE.md) for the measured outcomes.

After verified cleanup, `node preview/meters.ts --semantics "$SEED" "$PILOT_TIME"` requests bounded retrospective aggregates within 24 hours. Use the controller's 24-hex seed and the 13-digit timestamp from `dotdo-pilot-<time>.json`. Empty, delayed or sampled groups leave cost uncertain. The optional `node ../../poc/mutation-parquet/handoff/capture.ts "$PILOT_TIME" "$SEED"` writes a curated synthetic evidence file in the checkout. Review it privately before sharing.

After capture, append `--diagnose` to the meter command between 15 minutes after verified teardown and 24 hours from the trial start. It checks the two receipt hashes and issues up to four additional grouped reads, at most 16 GraphQL requests total. Only the exact trial Worker and recorded namespace IDs are eligible. Diagnostic sums follow receipt order and remain separate from `usage`. Missing or partial groups stay unknown.

An empty bucket can still have an incomplete multipart upload. For an endurance run whose only outstanding item is the bucket, follow the [multipart procedure](preview/MULTIPART.md) using the original receipt. The [private window guide](preview/ENDURANCE.md) documents the separate hosted limits. A teardown receipt is required even for rejected or interrupted measurements.

## Optional analytics and telemetry

A saved acceptance fixture supports a local SQLite dry run.

```sh
node preview/analytics.ts --local ../../poc/mutation-parquet/handoff/evidence/pilot-1797522537434.json
```

For a separate opt-in Iceberg comparison only, use `node preview/analytics.ts --semantics "$PILOT_FILE"` with a verified synthetic acceptance file. It creates a dedicated private catalog, bucket, sender and ingestion resources. Limits are 10 minutes, 24 SQL queries, 14 sender requests and 100 controller calls before cleanup, up to 400 including cleanup per invocation. Check `verifiedCleanup` and the cleanup entries. Resume an interrupted cleanup with `node preview/analytics.ts --cleanup --semantics "$ANALYTICS_RECEIPT"` using its own original receipt. SQL parity is independent of operational publication.

`client.inventory(scope)` reads registry state without waking owners. `client.telemetry(scope, owner)` wakes an owner and can register a route. A third argument of `true` requests an egress probe when the approved binding is enabled. Placement hints, ingress and egress cannot establish residency. Capture counters before and after each run. Treat wake discontinuities as missing data. See [telemetry](TELEMETRY.md) and [cost boundaries](bench/COSTS.md).

## Evidence

- The compact deployment passed [the hosted hour](../../poc/mutation-parquet/handoff/evidence/window-h19.json), [branches and generation recovery](../../poc/mutation-parquet/handoff/evidence/pilot-1797549712849.json) and [read rollback](../../poc/mutation-parquet/handoff/evidence/pilot-1797550947083.json) in three separate rehearsals. Check the identical Worker digest, complete replacement row under a new key before restoration, exact owner positions and deletion on the primary sink before clearing the rollback flag. [P19](../../poc/mutation-parquet/handoff/evidence/pilot-1797550453628.json) failed on that last audit and remains rejected.
- [Hosted acceptance](../../poc/mutation-parquet/handoff/evidence/pilot-1797537215247.json) covers owner restart after a lost response, a sealed operator export checked against the original order, missing-tail repair, [32 comparisons before, during and after rollback](preview/ROLLBACK.md), and independent sink verification. [Hosted branch recovery](../../poc/mutation-parquet/handoff/evidence/pilot-1797530254273.json) covers 16 unique versions and nine cuts. [Optional analytics](../../poc/mutation-parquet/handoff/evidence/analytics-69b2b658b3b793842a63d81d.json) records separate SQL parity.
- The [first hosted control](../../poc/mutation-parquet/handoff/evidence/pilot-1797523076691.json) verified 20 changes but missed its 45-second freshness threshold. A later series verified 20 changes per arm with p99 of 46,052 ms for [S3 control](../../poc/mutation-parquet/handoff/evidence/pilot-1797524081579.json), 17,186 ms for [S4 direct](../../poc/mutation-parquet/handoff/evidence/pilot-1797524218660.json) and 39,318 ms for [S5 sealed](../../poc/mutation-parquet/handoff/evidence/pilot-1797524363279.json). These short trials cannot establish sustained capacity.
- The [sparse tenant comparison](bench/SPARSE.md) covers authorized hot targets and cold restart locally. The [S3 aggregate query](../../poc/mutation-parquet/handoff/evidence/usage-1797524081579-1797525145185.json) still lacks Worker and owner groups after the extra diagnostics.
- From the repository root run `node poc/mutation-parquet/handoff/release-audit.ts --full` to check the archived workload decisions, cleanup, independent window bindings, metering receipts and cost boundaries. Retain the emitted evidence root with the release revision. This is an offline check against the recorded receipts. Repeat the nine-call private account census after any new run.
- Consult the [current ledger](../../poc/mutation-parquet/handoff/RELEASE.md), [measurement protocol](bench/PROTOCOL.md) and [scoring criteria](../../poc/mutation-parquet/handoff/SCORE.md) for remaining gates and limits.

## Account Worker in Test

[ACCOUNT.md](ACCOUNT.md) is the contract and [src/account](src/account) the Worker, `test-dotdo-accounts`. Run from `packages/runtime`, with `PLATFORM_ROOT` and `CLOUDFLARE_ACCOUNT_ID` set. Until `ACCOUNT_KEYS` exists every HTTP request is refused. Keys are written once, to a private file, and only their hashes reach the Worker.

```sh
"$PLATFORM_ROOT/bin/wrangler-lock" deploy --config src/account/wrangler.jsonc
node test/account/keys.ts <url> | "$PLATFORM_ROOT/bin/wrangler-lock" secret put ACCOUNT_KEYS --config src/account/wrangler.jsonc
node test/account/hosted.ts <url>
```

Another Worker in the same Cloudflare account binds to it privately. The binding decides who it is:

```json
{"services":[{"binding":"ACCOUNTS","service":"test-dotdo-accounts","entrypoint":"Accounts",
  "props":{"env":"test","caller":"platform","role":"manage","tenants":["studio"]}}]}
```

`FAULT_TEST: "on"` lets an HTTP caller kill its own account object with `x-fault: before-commit` or `after-commit`. Leave it out of any live deployment.

To change the stored tables, append a step in [ledger.ts](src/account/ledger.ts) and never edit an earlier one. `oldest` names the first build that can still run on the result. An older build refuses data past that point with `unsupported_schema`. To undo a deployment whose steps kept `oldest`, run `wrangler rollback`.

The second step keeps running totals of open holds. The first build (`b8a0ceb9`) can run on upgraded data, and the totals are recounted when a newer build returns. Its `check` and `import` refuse a journal in which an attempt took over from an expired grant, so run those on the current build. The same holds for an epoch whose first entry records a loss. Finish or repeat a `move` on the current build too.

`node test/account/scale.ts 50000` times `reserve`, `import`, `check` and live calls against a long journal. No `limits.cpu_ms` is set: the [default is 30 seconds per request](https://developers.cloudflare.com/durable-objects/platform/limits/), and no single step comes near it.
