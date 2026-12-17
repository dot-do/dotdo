# A Durable Object sending to another over a WebSocket

**Use direct RPC for sparse updates.** An active sender can reuse one WebSocket over a burst. Close it when the burst ends. The receiving DO can hibernate while connected. The sending DO holds an outbound socket and remains ineligible.

Run locally from the POC directory with its dependencies installed and loopback access.

```sh
node --test socket/socket.test.mjs
node socket/run.mjs --idle
```

The [harness](run.mjs) starts a fresh Miniflare instance with two SQLite classes. Its [sender](worker.mjs) calls `env.RECEIVERS.getByName(name)`, then either invokes `stub.append(frame)` through DO RPC or uses `stub.fetch` with an Upgrade header. The receiver returns a 101 with one end of a `WebSocketPair` and registers the other via `ctx.acceptWebSocket()`. The sender accepts the returned client with `ws.accept()`. All data stays local.

## What ran

One [workerd run](results.json) on December 17, 2026. The two modes send identical strings containing a sequence number, newline and newline-separated 700-byte fixture rows. The byte count includes this framing. It excludes transport headers and return receipts.

| Batches × rows | Verified bytes per path | RPC ms | Reused socket ms |
|---|---:|---:|---:|
| 20 × 1 with a 50 ms gap | 14,051 | 84.25 | 74.14 |
| 50 × 100 | 3,505,091 | 84.28 | 43.36 |
| 10 × 500 | 3,505,011 | 43.05 | 38.19 |

Each socket run upgraded once. The first row spans 20 caller requests. The others issue one caller request each. The Node stopwatch includes local dispatch, fixture generation, connection setup, SQLite commits and digest receipts. It excludes intentional pauses and full readback. The observations are sensitive to local dispatch and warmup. They establish transport feasibility and byte parity. No hosted latency or bill was measured.

In a separate two-message check, the same upgraded connection carried a second verified message after **12.5 seconds idle**. The receiver's constructor nonce had changed. The sender issued zero extra upgrades. This demonstrates local reconstruction on the receiving side. Cloudflare documents [server-only WebSocket hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) and [lifecycle conditions](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/). A pending request or timer also blocks hibernation. An [outbound connection delays eviction for up to 15 minutes](https://developers.cloudflare.com/changelog/post/2026-06-19-outbound-connections-keep-dos-alive/). Plan for disconnection at any time.

## Marginal cost of this hop

[DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) assigns one request to each method call on a DO stub, one to an upgrade and 1/20 to each incoming application message. Outgoing messages have no request charge. Show a range for the return receipt because it arrives on the sender's outbound connection. The lower estimate counts only recipient messages, the upper also counts each returning ACK as incoming on the sender. Both include one upgrade. For N batches, RPC uses N request equivalents and the socket uses 1 + N/20 to 1 + N/10. The 50-batch run therefore costs 50 versus 3.5–6 equivalents on this dimension.

At prorated paid overage rates, a million **batches** cost $0.15 for those direct stub calls. With 50 batches per connection the socket costs $0.0105–$0.018 for requests. Extra duration at 0.128 GB × $12.50 per million GB-s costs $0.0016 per extra millisecond per million batches. **About 83–87 ms of extra billed time per batch consumes the entire request saving.** A 60-second avoidable gap costs about $96 per million gaps. At 10 batches per connection the request cost is $0.0225–$0.030 per million batches. At one batch per connection the upgrade alone equals a direct call. Count incremental duration only where the object would otherwise have been idle and eligible. These examples exclude shared sender ingress, common SQLite operations, changes to active CPU and wall time, plan allowances and billing increments. A returned RPC capability can also share a single session over a burst.

## Delivery boundary

One batch is in flight. Each receipt confirms the sequence and SHA-256 after the receiver's SQLite transaction and `storage.sync()`. Verification regenerates every expected packet and compares the complete ordered inbox. [Tests](socket.test.mjs) close the connection and replay a committed packet, then try a gap and conflicting replay. Both transports preserve the same prefix. The harness simulates replay by resubmitting the identical bytes.

Production needs a durable sender outbox, an authenticated owner and epoch, bounded retry and a replay cursor. An absent receipt leaves the commit uncertain. Reconnect and replay exactly the same bytes before advancing. A socket write alone proves no delivery. This inbox models one owner per receiver and retains every packet. Its receipt covers durable inbox acceptance only. A published Parquet head requires its own checkpoint.
