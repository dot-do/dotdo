# Driver stall witness

This optional Node benchmark diagnostic compares the offer loop with an independent timer in a local worker thread. It makes no network calls and receives no application inputs. Importing the module starts nothing.

Use `await startStallWitness()` inside the timed trial, before warmup. Use `span('sample', fn)` for synchronous work. For an awaited operation, call `begin('history')` before the operation and invoke the returned function in `finally`. Await `close()` before measuring active time, and again in cleanup if necessary. Closing is idempotent. A complete report has `unfinished === 0`. Bind the module hash to the trial revision, keep the report with the measured result and enable it equally for both arms. Keep the original v3 sample count, order, clocks, receipts, deadlines, retry policy and budget checks unchanged.

Both loops sample every 50 ms and once at shutdown. A gap is an elapsed interval of at least 100 ms between successive samples. Each summary records its largest gap and counts all qualifying intervals. UTC stamps locate them on the run timeline. Elapsed milliseconds come from the common performance clock. Neither clock is adjusted to explain a missed deadline.

- `correlation.mixed` counts overlapping pairs where both loops missed a scheduled beat at the same time. The interval includes the common nominal 50 ms before both deadlines elapsed. One long gap may contribute multiple pairs.
- `correlation.mainOnly` counts main loop gaps inside full peer coverage with no such overlap. The witness retains the first 4,096 qualifying gaps per loop for correlation. On overflow it sets `complete` to false, reports only observed overlaps and omits negative findings.
- Each gap or phase aggregate includes count, total duration, maximum and the eight longest intervals. Phase names are fixed. Values, errors, paths, keys and thread identifiers are excluded. Nested phases overlap, so their totals cannot be added to recover elapsed time.

A gap on both loops cannot establish a machine-wide cause. A main-only gap overlapping a SQL call narrows the investigation, but the thread could itself have been paused in that call. Neither observation excuses a late arrival, queue breach or missed cut.

Run `node --test --test-concurrency=1 bench/stall-witness.test.ts` from `packages/runtime`. A separate local Node 22.23.3 check using the same 500 ms blocking wait recorded a 502.8 ms main gap and a 51.2 ms maximum peer gap, with one main-only gap and no mixed gap. The deterministic shared-gap test feeds synthetic timestamps into the correlator. These checks validate instrumentation only. Earlier windows cannot be retrospectively diagnosed from this trace.
