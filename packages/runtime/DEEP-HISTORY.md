# Owner history beyond 1,000 versions

**An owner can export 1,001 versions and still refuse a writable restore to its first version.** The [restore preflight](src/restore.ts) caps both current and selected owner positions at 1,000. Each archive must also fit the byte and shared storage budgets. Choosing an earlier pin or compacting the projection leaves the current owner sequence unchanged.

## Reproduce locally

From `packages/runtime` with installed dependencies and the built sibling packages, run `node --test test/review/deep-history.test.ts`. The [test](test/review/deep-history.test.ts) uses a fresh loopback workerd, a SQLite owner, checkpoint intake, local R2 and authenticated writer and operator clients. It limits client calls to 64 and removes the private test directory at shutdown.

On Node 22.23.3 with dotdo at `5eda7b88` and primitives at `809f8c0`, the test took 964 ms and made 56 requests. One initial write and 16 batches produced 1,001 versions of one document. The drained owner exported 11 pages totaling 1,072,694 bytes including receipts. The last receipt matched the independently retained command. Changing its data failed verification.

The first pin still served version 1. Restore returned `restore_budget` with the current head at 1,001. Inventory showed the active route with no pending recovery or retired owner. Status, current pin and document were unchanged. A stale head failed. A conditional write against the current head committed on the original generation. Retries at positions 1 and 1,001 returned the original receipts. Strict sync and a receipt-fenced read reached 1,002 with zero pending.

## Operator response

Keep the active owner and its archive intact. Verify the current pin, inventory and owner positions before resuming writes. [Export and verify evidence](RUNBOOK.md#export-an-owners-recovery-evidence) with a separately trusted seal and original command inputs. The export supports receipt reconciliation. Writable generation replacement beyond the cap remains unavailable. This local check gives no hosted capacity or disaster-recovery guarantee.
