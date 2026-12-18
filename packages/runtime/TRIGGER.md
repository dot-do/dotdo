# Receipt-driven publication

[`PublicationTrigger`](src/trigger.ts) runs one asynchronous publication callback at a time. Use one trigger per authorized publication set. A successful mutation gives the caller a reason to check the complete frontier. The callback must still resolve sources, validate every position, apply the recovery fence and verify the resulting cut. The scheduler has no access to receipts, credentials or manifests.

## Driver integration

Start after warm-up. Monitor `done` immediately so a poll failure stops further offers. In the first successful mutation path call `observe()` once after recording the receipt. Replaying the same receipt for verification needs no additional notification.

```ts
import {PublicationTrigger} from './src/trigger.ts'

const trigger = new PublicationTrigger({
  intervalMs: 1000,
  coalesceMs: 5,
  signal: shutdown.signal,
  poll: async ({signal}) => {
    signal.throwIfAborted()
    return pulse(false)
  },
})
const monitor = trigger.done.catch(error => fail('consumer', error))

// Inside the producer, after awaiting and recording an acknowledgement
trigger.observe()

// After stopping offers and joining all outstanding mutation calls
trigger.close()
await monitor
```

Use a `finally` block for shutdown in a live driver. Check recorded failures and attempt an independent, strict final drain where safe. A drained trigger cannot prove sink delivery or successful publication. The callback can return `false` when a cut is deferred. Only another notification or a watchdog sweep schedules a retry. A thrown error stops the trigger. Do not await `close()` or `done` inside the callback itself.

## Scheduling and shutdown

- The first hint sets the coalescing deadline. Subsequent hints leave it unchanged. The default delay is zero. A hint during a poll reserves one follow-up. There is one timer and one pending deadline regardless of burst size.
- The first watchdog deadline is one `intervalMs` after construction. Each actual poll start resets it. A watchdog takes priority when both deadlines are due and consumes any pending hint. A busy callback can delay a sweep. One overdue sweep runs upon release. Periodic work with an independent cadence, such as managed sink reconciliation, needs its own deadline check inside the callback.
- `observe()` returns `false` after shutdown begins. `close()` cancels the watchdog, joins any active call, runs one outstanding receipt check if needed and returns the same promise as `done`. A clean idle close runs no poll.
- `abort(reason)` or cancellation of the supplied signal drops the pending hint and aborts the callback signal. The trigger waits for the active callback to settle before rejecting `done`. Use cancellation-aware I/O or a bounded timeout in the callback. Cancellation cannot undo a completed head switch. The first failure or cancellation reason wins.
- `stats` returns a snapshot of accepted observations, coalesced hints, receipt and watchdog starts, and `missedTicks`. The last counter measures whole watchdog intervals spent inside each poll, including verification. It excludes timer dispatch delay and does not measure durable backlog.

Both delays must be whole milliseconds within the signed 32-bit timer range. The watchdog interval must be positive. Run `node --test test/trigger.test.ts` from `packages/runtime` for offline virtual-clock checks.
