# Private read rollback rehearsal

From `packages/runtime` with the matching built dependencies and Node 22.19+, run `node --test preview/rollback.test.ts`. The test uses one temporary loopback Worker. It corrupts a returned field while preserving the count and pin, checks that the switch is refused and the original writer remains unchanged, then completes the rehearsal with real owner, projection and local sink data.

The private [acceptance pilot](pilot.ts) runs these checks as part of `node preview/pilot.ts --semantics acceptance`. Follow the [inventory, access and cleanup procedure](../RUNBOOK.md#private-semanticsdev-preview) first. The extension uses a separate expiring viewer restricted to the live namespace, with write and operate disabled. Its random credential stays in memory. The Worker definition contains only its digest. The operator performs both successful flag changes and the deletion.

## Evidence required in order

Each comparison checks the complete two-owner vector and all authorized rows against [owner history](../test/oracle/history.ts). The [shadow verifier](../test/oracle/shadow.ts) checks documents and both graph directions with and without tombstones, an exact incoming URL and a point including tombstones. These eight queries run four times.

1. Check the earlier audited cut with explicit pins before installing an incoming override. Deny viewer access to flag reads and changes, and reject a session that includes a hidden tenant.
2. Reject a stale flag update. Check the earlier view again after another write. Use default incoming reads and pin the other kinds explicitly for this comparison. Both the prior unlink and the new deletion must fail a freshness fence on the rolled-back incoming path. The point query and owner read must expose the deletion.
3. While the override remains active, verify the current owner balance through the provider and audit all actual sink files. Retain SHA-256 fingerprints of the file inventory with per-file digests and of the owner versions. Compare the proposed replacement with explicit pins and both required receipts. Check that the neighboring namespace and other query kinds still have clear flags. Any failure stops before clearing the override.
4. Clear by expected commit. Repeat with default reads and both receipts. Require the exact replacement commit and the same results. The final 15-query comparison across both grants still runs separately after compaction. Require verified teardown.

The extended acceptance trial records `rollbackSchema: 1` and waits 60 seconds after deployment for route and binding propagation within the expiring grant. At equal visibility polling and without transport retries, this adds 55 client calls, one inbox listing and a read per listed file. The existing caps stay at 300 client requests, 50 mutation attempts, 10 MiB of request bodies, 20,000 query reads and 15 minutes. Failures reject the pilot. The [controller](cloud.ts) tears down its disposable resources even after a failed comparison. This exercise switches one namespace and one query kind on a synthetic workload. It does not measure sustained freshness or replace generation recovery.
