# Measuring generator pauses

W5 and H10 lost admission even though every position replayed. Existing evidence puts some stalls inside publication calls, and others outside any known network operation. To distinguish a blocked main loop from a simultaneous loss of timer progress, run a fresh pair with identical diagnostics in both arms. The change also groups adjacent benchmark evidence writes, so attributing a difference between campaigns to the timer alone is invalid.

## Local commands

Run inside `packages/runtime` with Node 22.23.3 and built sibling packages.

```sh
node --test bench/stall-witness.test.ts bench/audit-window.test.ts
DOTDO_ARCHIVE_HANDLES=8192 node bench/receipt-pairs.ts --local 30 2 --diagnostics
DOTDO_ARCHIVE_HANDLES=8192 node bench/receipt-pairs.ts --local 3600 2 --diagnostics
node bench/audit-window.ts "$CLOSED_WINDOW_DIR"
```

Each arm has a private root and the original six pinned query checks. Keep the hour contingent on the screen. Use the same one-second watchdog and the periodic managed sweep in the receipt arm. See [hosted admission](../preview/ENDURANCE.md) for the separate explicitly polled protocol. A short run and an hour have different sample counts, interruption weight and drain reserves.

## Interpreting the timers

Use `span('sample', fn)` for synchronous operations. For asynchronous work, call `begin('history')` before the operation and invoke its returned function in `finally`. Close is idempotent. The peer receives no application inputs and performs no network I/O. Each timer also samples at shutdown. One long gap can contribute multiple overlap pairs.

A separate Node 22.23.3 check with a 500 ms blocking wait recorded a 502.8 ms main gap and a 51.2 ms maximum peer gap, with one main-only gap and no mixed gap. The shared-gap test feeds synthetic timestamps into the correlator. Earlier trials lack these observations.

## What the report measures

- A 50 ms main-loop timer and an independent Node thread with the same monotonic origin measure gaps of at least 100 ms. Each retains up to 4,096 gaps for correlation. The report keeps the eight longest intervals per category. A shared interval longer than 50 ms counts as overlap. With incomplete traces, no gap receives a main-only classification. Even complete overlap cannot identify an OS, CPU, disk, suspension or network cause.
- The witness wraps synchronous SQLite work separately from publication, query, owner history, retry and archive capture spans. These spans can overlap. Their sum need not equal elapsed time. The peer starts and stops inside active time. A failed peer or unfinished span disqualifies the evidence.
- Only the observer's local SQLite log groups adjacent operations. It keeps WAL and the same synchronous setting. No transaction spans asynchronous work. The application owner, receipt, outbox and result checks are unchanged. The dispatch timestamp immediately following the evidence transaction is retained with the reply. Independent verification requires one such timestamp per first attempt, between the recorded send and receipt. Both the old queue delay and the new delay through dispatch must fit 250 ms. Exceeding the limit rejects the result even if every row replays.
- Keep the private evidence database, inbox and result bound by their original hashes. The sanitized report includes aggregate phase counts and timer maxima. No adjustment to clock limits, failure timestamps, publication deadlines, recovery or prices follows from a timing diagnosis.
