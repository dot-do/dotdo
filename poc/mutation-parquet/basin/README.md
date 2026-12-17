# Optional Cloudflare analytics with Basin SQL

17 December 2026 · Semantics.dev · [Application integration](../../../packages/analytics/README.md) · [Rewrite plan](../REWRITE.md)

**The live Iceberg branch matched the local Parquet projection.** A temporary Worker submitted the same synthetic input to its own binding-only stream. A pass-through pipeline wrote a Zstandard Parquet Iceberg table in a separate private bucket. The TypeScript engine queried that table over Cloudflare's HTTP API from the test controller. No change was made to the existing streams, sinks or pipelines. The sender was deleted and its absence verified. The bucket, catalog, stream, sink, pipeline and synthetic rows remain available for parallel tests.

| Stage | Evidence |
|---|---|
| [Send](sent-1797519632444.json) | 2,205 rows acknowledged in 1.271 s at the Worker. Four logical owners, 2,000 mutations, 200 identical retries and five isolated controls. |
| [Visibility](visibility-1797519632444.json) | A query sent at 64.385 s returned zero at 65.391 s. The next query, sent at 72.892 s, returned 2,204 at 74.796 s. This probe filters namespace only and intentionally excludes the one differing namespace. Times start with the Worker send. Polls bound first observation, not the catalog commit time. |
| [Full verification](verified-1797519632444-1797519811680.json) | All 14 fields of all 2,205 deliveries, including multiplicity, matched the fixture digest. Then scope filters removed controls for tenant, environment, namespace, branch and generation. All 2,200 scoped positions and hashes matched including retries. |
| [Engine and independent query](compare.ts) | The optional engine returned 2,000 unique mutations, with 500 Dataset changes and 1,500 Repository changes. A separate window query chose each latest revision before excluding deletes. Its 1,400 live IDs and sequence numbers matched the local projection exactly. |
| [Earlier verification](verified-1797519632444-1797519767486.json) | The first count took 3.241 s, the grouped count 0.863 s. On repeat they took 0.902 s and 1.078 s. Reported scans were 165,715 bytes per count. These are individual end-to-end client times. |

This test exercises real binding ingestion, Iceberg delivery and the SQL API. Its matching local input comes from the same deterministic [fixture](fixture.ts), without an intermediate SQL read. It does not test a live application outbox, an integrated production router, sustained throughput, tail latency or per-tenant policy enforcement in Cloudflare. The query engine exposes only the two historical count metrics. The raw and latest-state queries above are restricted verification scripts. The producer uses `h` for a whole-record digest. The local adapter converts the data digest to the projector’s UInt64 form. For the real `versions` contract, retain the existing content hash separately and map a full position digest to the analytical column.

## When to use each path

* Route transactions and strongly fresh reads to the current owner. Serve points, filters and graph traversal from the fast, versioned Parquet indexes when the requested cut permits.
* Use [Basin SQL](https://developers.cloudflare.com/basin-sql/query-data/) for historical aggregates over cataloged Iceberg tables. Its [SQL dialect](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/) also supports joins, CTEs and window functions. It cannot query loose `docs.parquet` and `rels.parquet` files directly. Store actual records, not only references to sealed log files.
* The [Iceberg sink](https://developers.cloudflare.com/basin-pipelines/sinks/available-sinks/r2-data-catalog/) rolls no faster than every 60 seconds. Maintain independent sink coverage and replay from each owner. An empty response during lag must not be represented as a complete current result. Scope by authorized owner and generation sets when expanding beyond a single generation per namespace. Forked overlays need resolved ancestry before cross-branch snapshot queries.
* An [earlier Semantics run](../../../../sb-pocs/poc/results/pipelines-r2sql.md) reported a 79 s median for six probes. The [later catalog investigation](../../../../data/docs/research/2026-12-15-scrape-recon/results/r2-data-catalog.md) found even a point lookup could scan 67 MB after compaction. Retain the option of ClickHouse for frequent dashboards and DuckDB for local analysis. Test real query distributions at matched freshness and concurrency.

[Basin SQL pricing](https://developers.cloudflare.com/basin-sql/platform/pricing/) includes 10 GB monthly, then $0.0025 per compressed GB with a 10 MB minimum per query. The marginal floor is about $25 per million small queries before allowances. At 1 GB each, the same million queries would be $2,500. [Pipelines](https://developers.cloudflare.com/basin-pipelines/platform/pricing/) lists $0.04/GB for transforms and $0.06/GB for uncompressed Iceberg sink output beyond the respective allowances. [Catalog](https://developers.cloudflare.com/basin-catalog/platform/pricing/), R2, compaction and compute are additional. These are estimates at list prices.

## Reproduce from `poc/mutation-parquet`

```sh
node --test basin/evidence.test.ts
node basin/compare.ts --local 1797519632444
npm --prefix ../../packages/analytics test
```

The local checks use the recorded evidence and a pinned schema digest. Live checks additionally require the operator's local `basin/resources.json` inventory. Restore that file to reuse an existing fixture. Run `node basin/setup.ts --create --semantics` only when provisioning a new fixture or resuming its setup. Provisioning without the inventory creates separate resources.

For a live check, use the authorized Semantics.dev Wrangler session and set `WRANGLER_BASIN_SQL_AUTH_TOKEN` or provide `BASIN_ENV_FILE` pointing to a local file with that variable or the benchmark `CF_SEMANTICS_TOKEN`. No token belongs in git, a client or a query parameter. Earlier setup provisioned Cloudflare's catalog sink with the existing Semantics benchmark token, which the service stores for ongoing delivery. Use separate write and query credentials for production. The object store has no public domain, the stream's HTTP ingestion is disabled, and no permanent Worker is needed for the fixture.

```sh
node basin/compare.ts --semantics 1797519632444
# A new bounded synthetic example prints a new start value
node basin/send.ts --semantics
node basin/poll.ts --semantics "$START"
node basin/compare.ts --semantics "$START"
```

Set `START` to the printed value. Poll once immediately after the sender returns. Subsequent verification can run without polling. The stream is private and the fixture is intentionally separate from the original benchmark. The catalog and sink require a persistent credential. For teardown stop the named pipeline, delete only its sink and stream, then retire the dedicated catalog and bucket after confirming the fixture data can be discarded.
