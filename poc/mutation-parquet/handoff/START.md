# Start the dotdo rewrite

Open the local **dotdo** worktree below in a new orchestrator session. Include the adjacent **primitives.org.ai** worktree as the second writable root. Both use the local branch `codex/dotdo-rewrite`. The research snapshot is `3eb5d156` in dotdo. The primitives starting revision is `ff3be3b`. The original project checkouts remain separate.

- [dotdo](/Users/nathanclevenger/.codex/worktrees/dotdo-rewrite/dotdo)
- [primitives.org.ai](/Users/nathanclevenger/.codex/worktrees/dotdo-rewrite/primitives.org.ai)

## Paste this as the first message

```text
/goal Orchestrate the dotdo rewrite end to end. Work in /Users/nathanclevenger/.codex/worktrees/dotdo-rewrite/dotdo and its sibling primitives.org.ai. Read poc/mutation-parquet/handoff/EXECUTION.md, STATE.md and SCORE.md there, then poc/mutation-parquet/REWRITE.md. Execute the seven release gates, beginning with a failing public last-item reservation and lost-response retry test. Deliver the real durable owner, dotdo dev, ai-database integration, audited Pipelines → R2 global index, exact authorized forward and reverse queries, branches, variants, merges and optional Basin SQL. Prove the same workload locally and on an isolated Semantics.dev preview, including restart, repair, shadow comparison and rollback.

Lead parallel implementation and independent verification agents. Use TypeScript for all new scripting. Keep the evidence ledger current across compactions. After correctness, run divergent optimization experiments on the real end-to-end path. Target 10× lower all-in cost per million verified mutations, 10× higher sustainable verified throughput and 10× lower p99 commit-to-query latency against a matched control. Report tradeoffs, verify winners through compaction and failure, and keep iterating while viable experiments remain. Never trade away correctness, durability, isolation or freshness to improve a score.

Continue through implementation, tests, deployment to the isolated preview, tuning and release evidence. Do not stop at a plan, POC, green unit suite or first speedup. Preserve unrelated work and existing cloud resources. No production traffic changes, secret disclosure or public releases. If blocked, continue independent work and report the precise missing permission or decision. Separate release readiness from measured progress toward each 10× target.
```

The single message above sets the goal and supplies the implementation instructions. [Execution guide](EXECUTION.md) · [Gate ledger](STATE.md) · [Benchmark comparison](SCORE.md) · [Architecture plan](../REWRITE.md)
