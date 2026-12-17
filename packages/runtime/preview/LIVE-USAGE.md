# Single live Worker usage check

This optional diagnostic checks whether an isolated hourly Semantics.dev script returns Worker request and CPU aggregates while it still exists. Use it only during a future authorized one-hour trial. It has no effect on admission or the settled invoice estimate.

From `packages/runtime`, run this once around minute 45 with the same host, user and private temporary directory as the running preview. Use the 24 lowercase hex digits from the active controller receipt filename and the 13-digit start time from its matching pilot filename.

```sh
node preview/live-usage.ts --semantics "$seed" "$pilot_start"
```

The command checks the private hourly profile, resource identities, build, ready event, recent inbox activity, controller counters and expiration. It checks again after acquiring the existing account-verified session. The query covers completed UTC minutes starting at or after readiness, ending before dispatch. The probe stops admitting work one timeout before the first hour after readiness ends.

The probe reserves `$TMPDIR/dotdo-live-usage-<scriptSHA256>/` atomically before authentication. Keep that directory in place. An interrupted, refused or unsuccessful attempt consumes the reservation. The directory contains `claim.json` and, after completion, `result.json`. An isolated claim means the outcome is unknown. Do not retry. The script digest matches the archived Worker name hash. The active file digests identify snapshots that will change by teardown.

Budget one additional GraphQL read separately from the controller and the retrospective reads. Session acquisition is separate. The request uses an exact script filter, a 15-second timeout, a 64 KiB response limit and no redirects or retries. Only an exact single returned script with valid totals produces `observed`. Missing data and errors exit nonzero with no totals. A reported total can be sampled, delayed or partial. Do not extrapolate it to the full window, add it to overlapping settled counts, or substitute it for a missing billing category.

Following verified cleanup and the ordinary pilot capture, run `node poc/mutation-parquet/handoff/live.ts "$pilot_start" "$seed"` from the dotdo root to bind an observed or empty result to the same script, original inventory and final receipt. Check `node poc/mutation-parquet/handoff/release-audit.ts`. Count the additional query once. Preserve failed attempts in the operator log. A separate observation of CPU during a partial period leaves the full window unpriced.

Run `node --test preview/live-usage.test.ts` for offline checks with synthetic receipts, mocked authentication and mocked HTTP responses.
