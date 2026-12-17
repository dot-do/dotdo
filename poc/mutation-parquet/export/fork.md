# Historical fork of a hosted Durable Object

The [controller](fork.ts) creates a temporary Worker and a single fresh SQLite namespace in Semantics.dev. The [Worker](fork-worker.mjs) accepts only expiring authenticated POSTs with fixed test actions. One DO serves the original database. A second DO in the same namespace receives the branch.

## Historical selection on December 17, 2026

**The [second test](fork-1797516406409.json) verified both forms of time travel and a hosted fork.** On a fresh object we first confirmed that bookmark A was available in cold storage, then selected a timestamp at 14:05:20 UTC, then committed B with an update, delete and insert. After B became available, its bookmark yielded the new rows. The intervening timestamp yielded the exact same bookmark and data as A. Logical replay populated a separate DO and its edits left the original untouched. The three downloads took 1,056 ms, 888 ms and 1,821 ms for A, B and the timestamp respectively. The deliberate 78 and 75 second waits before reading A and B are separate.

Run `node export/fork-audit.mjs export/fork-1797516406409.json` offline. For an authorized repeat use `node export/fork.ts --semantics --settled`. This path uses only the ID returned by the new fixture and never discovers a target from an inventory.

### Earlier timestamp before confirmed cold storage

**A hosted branch replayed A exactly while the source stayed at B.** The [receipt](fork-1797516160213.json) records equal content digests for the ordered A rows and the newly populated branch. A branch-only edit changed its digest. The independent source reread still matched B. The aggregate result remains `ok: false` because all six timestamp reads failed, including one attempted 305.933 seconds after A. Run `node export/fork-audit.mjs export/fork-1797516160213.json` from the parent folder to audit each outcome offline.

| Selector | Expected database | HTTP | Archive including WAL | Download |
|---|---|---:|---:|---:|
| Bookmark A | Three original random values | 200 | 17,166 bytes | 1,074 ms |
| Bookmark B | Update, delete and insert | 200 | 21,286 bytes | 803 ms |
| 13:57:47 UTC | Version A | 400 | None | Unavailable |

Both successful ZIPs contained matching bookmarks and exact ordered rows. A committed at 13:57:30.908 UTC and B at 13:57:51.621 UTC according to the DO clock. The client selected a timestamp 16.092 seconds after A and 4.621 seconds before B. Cloudflare repeatedly responded “Requested time is before this database existed.” The first successful downloads started 100.592 and 81.027 seconds after their respective commits. Those waits were deliberate. They give upper bounds for availability in this test.

**Prefer explicit bookmarks for a precise fork.** These observations are consistent with timestamp selection depending on the first recorded cold state. Two experiments cannot establish a precise timing rule. Falling back to latest would silently select version B. Carry the requested bookmark plus a data validation digest and return an explicit failure if the selected state cannot be verified.

## What the test proves

1. Commit three randomly generated synthetic values to the original. Record the ordered rows and bookmark A.
2. Record a timestamp strictly inside the gap. Commit B with an update to key 1, a delete of key 2 and an insertion at key 4. Key 3 preserves its original random value. Both database states contain three rows, so a count alone cannot distinguish them.
3. Leave time for cold storage. Address just this object by ID. Request independent exports at bookmark A, bookmark B and the intervening timestamp. [Cloudflare’s beta endpoint](https://developers.cloudflare.com/api/durable-objects/namespaces/methods/export/) accepts a bookmark or a timestamp within 30 days. [Cold storage can lag recent writes](https://developers.cloudflare.com/api/tooling/durable-objects/export/).
4. The [verifier](check.ts) allows exactly `main.sqlite`, `main.sqlite-wal` and `BOOKMARK.txt`. It rejects incomplete exports, checks SQLite integrity with the WAL beside the database, and returns the ordered rows. Check every key and value against the source snapshots. Require exact bookmark equality on bookmark reads. For a timestamp read, check the content and record whether the service returned A's exact bookmark.
5. Transfer the verified rows of historical A into the branch. Confirm a different object ID and identical content. Change key 2 there, then independently reread both DOs. The original must still have B and the branch must have the edited A.
6. Delete the ephemeral Worker and verify its namespace is absent. The receipt contains hashes of the synthetic rows and no API credentials, IDs or raw bookmark strings.

## Reproduction and scope

Run `node --test --test-name-pattern='fork|incomplete' export/restore.test.ts` from the parent folder for offline tests with Node 22.19+ and the system `zip` and `unzip` utilities. They apply a real SQLite WAL and check rejection of incomplete, missing-WAL and empty-bookmark fixtures.

An authorized `node export/fork.ts --semantics` creates temporary hosted resources. The driver uses the prior test account check, waits 45 seconds for Worker propagation and at least 75 seconds after B for cold storage. It spaces retry waves by at least 65 seconds. Each wave has at most three exports, with three waves allowed. The test is intentionally small and uses random synthetic values in an authenticated URL path for transfer. Real data requires an authenticated body or a private bulk transport.

The first run was manually paused to respect an account-wide export limit observed by another test. Its original timestamp retries were retained. The checked-in controller now enforces pacing itself and stops retrying the specific HTTP 400 above. Separate checks preserve evidence of a successful bookmark fork even if timestamp selection failed.

This is logical replay of one application table into a fresh object. Schema, indexes, deployment configuration, alarms and other application state require their own restore procedure. The test leaves the original in place throughout both historical reads and the branch edit. A cross-owner fork also needs a trusted vector of source positions and consistent identity remapping.
