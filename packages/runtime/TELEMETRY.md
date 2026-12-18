# Owner inventory and trial counters

An operator can call `client.inventory(scope)` to read already recorded state for the authorized roster. This call reads the registry and leaves owners asleep. Search the returned rows by logical owner, name or physical ID. A roster entry without a registered route reports inactive. A recovery intent can also make a registered owner temporarily inactive. Keep inventory private. It contains tenant identifiers, physical IDs and recovery references.

- `route` includes the current generation, epoch and physical ID. `name` is the physical name used to derive that ID. `retired` keeps the prior name, desired placement, terminal audited head and recovery archive hash. The registry decides authority independently of telemetry.
- `desired` is the location hint recorded on creation of this epoch. `requested` is the current configuration. A new hint never relocates an existing owner. Jurisdiction and actual service location are unknown in this preview. Changes in observed egress can reflect changes in routing. Automatic moves remain disabled.
- `observations` contains gateway ingress and audit events with their epochs. An ingress event records the gateway colo. The separate `egressHistory` contains successful demand probes from inside the DO. `latestEgress` selects the current epoch only. Failed probes and ordinary activity samples cannot replace it.
- `telemetry` is the most recent explicit sample for the active physical route. `telemetryHistory` contains the newest 32 summaries across epochs. The registry retains up to 32 full samples and 32 successful egress observations separately per epoch, ordered by observation time and wake sequence. Export trial evidence before those windows rotate. Existing ingress and audit events and retired routes have separate retention. They grow with usage.

## Taking samples

Use `await client.telemetry(scope, owner)` for one owner with `operate` permission. This request resolves and wakes that owner, reads its private SQLite counters and writes one private sample in the registry. Sampling an unregistered roster entry may create a route. No periodic heartbeat is scheduled. Avoid turning every request into a sample.

Only `client.telemetry(scope, owner, true)` with the Worker binding `COLO_URL` set exactly to `https://workers.cloudflare.com/cf.json` enables a probe. The DO sends a fresh GET with a two-second timeout, follows no redirects, caps the response at 16 KiB and retains only the three-letter colo, time and status. It passes no caller credentials, custom headers or object identifiers. Remove the binding to disable egress. An unavailable probe leaves the owner sample usable. Local tests intercept every probe in Miniflare. No live egress was verified here.

## Reading trial evidence

Run before and after collection in distinct phases with all configured grants in an isolated deployment. Use the same sampling schedule for both arms. Use bounded chunks for large rosters.

```ts
import {summarizeTrial} from './src/telemetry-model.ts'

const collect = () => Promise.all(space.owners.map(o => client.telemetry(space, o)))
const before = await collect()
await runMeasuredWorkload()
const after = await collect()
const summary = summarizeTrial(before, after)
```

- The owner SQL sum uses actual cursor reads and writes after draining bounded results. This includes completed statements later rolled back. A statement that raises before returning a cursor contributes an error and can have unobserved work. Schema setup uses a multi-statement call. These counters cannot substitute for a billing export.
- `registrySql` brackets the earliest initial and latest final registry sample once across all owners. This window can include other requests. Partial grants withhold the registry totals. `databaseGrowthBytes` measures the change in allocated SQLite bytes. Include retained bytes, delivery, R2, requests, sampling itself, retries and recovery separately in the price boundary.
- `usage` includes write attempts, committed changes, replay hits, failures, link deltas, history reads including delivery, alarm runs and sends. Intent, immutable version and receipt byte counts measure serialization and hashing workload. They do not establish CPU time. Obtain actual CPU and billed duration separately.
- `receipts` is an independent change in journal count, checked against the committed sequence. `pending` counts changes above the smaller of the contiguous audited and published positions. `oldestPendingMs` uses the timestamp of the first unreleased mutation. `oldestObservedMs` only covers the two sampled endpoints. `peakPendingPerWake` may include work before the baseline. Capture in-trial backlog age independently for a sustained claim.
- Wake IDs change on reconstruction. A discontinuity yields `complete: false` and null affected counters. A changed physical roster, overlapping collections or inconsistent counters reject the comparison. Keep raw snapshots privately and use provider metrics to fill gaps. Do not infer zero work from missing observations.

Run `node --test test/telemetry.test.ts` in this package and `npm run test:owner` in the sibling digital-objects package.
