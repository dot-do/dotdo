# Scoring a paired performance experiment

Run from `poc/mutation-parquet` with Node 22.19+. Tests use synthetic arithmetic only.

```sh
node --test handoff/score.test.ts
node handoff/score.ts /path/to/measured-pair.json
```

Supply JSON with `control` and `candidate`, both following [Arm](score.ts). Rerun the control during each campaign. Use distinct variant names and four unique run IDs. The scorer rejects different campaign IDs, windows starting more than 24 hours apart, or different durations between corresponding points. Saved pairs can be rescored later.

| Field in each arm | Required meaning |
|---|---|
| `campaignId`, `variant` | Nonempty strings identifying the campaign and implementation |
| `workloadHash`, `pricesHash` | Matching lowercase SHA-256 digests of the fixed workload specification and pricing sheet. Include topology, payload mix, authorization, read mix, warm-up, replay, compaction, capacity ramp and freshness endpoint in the workload. |
| `recoveryHours`, `p99BudgetMs`, `pendingBudgetMs` | Same positive retention and latency budgets |
| `capacity` | Highest passing sustained load from the same open-loop ramp. Require `higherRateFailed: true` with evidence of the next step exceeding a capacity or freshness bound. A capped generator cannot establish capacity. |
| `matched` | Same offered load in both arms at or below both capacities. Include positive `usd` and `costBoundary: "all-in-marginal-v1"`. Price source and projector SQL, requests, duration, CPU, storage, delivery, verification, reads, retries, compaction, retained history and recovery at the same marginal rates. |

Each point supplies `runId`, UTC ISO `startedAt` ending in Z, integer `seconds` ≥ 3,600 and equal positive integer `offered` and `verified` counts of unique changes. Count retries only in spend. Include fill and drain time. Require `exact: true` after an independent check of the pinned documents, both link directions, deletions, isolation, replay and full source positions. Require `backlogStable: true` for bounded queues and maintenance debt. Report maximum `oldestPendingMs` and positive `p99Ms` from source commit to the first correct authorized read at or beyond that change.

The three improvements are candidate/control verified capacity, control/candidate USD per million at matched load and control/candidate matched p99. Their minimum must reach 10 for `meets10x`. A Pareto improvement can fall short. Mixed gains and regressions are a tradeoff.

The tool checks summaries. It cannot authenticate raw receipts, infer missing charges or establish confidence from one pair. Keep source logs, counts, failed ramp steps and billing measurements. Repeat interleaved pairs before claiming a win. Earlier burst timings, send acknowledgements and partial costs are unsuitable controls.
