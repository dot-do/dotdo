# Local Durable Object capacity

**10,000 distinct names persisted and reopened successfully, with 1,000 objects in each working set and at most 16 requests in flight.** The 10,000-name run verified 110,000 documents and 20,000 append-only log batches after restarting workerd. All 30,000 calls passed. This establishes a tested size for thin source objects on this Mac. The maximum resident population, saturation point, long-running stability, and Cloudflare capacity remain unknown.

The December 17, 2026 run used an Apple M3 Ultra Mac Studio with 28 cores, 96 GiB RAM, Node 26.9.0, Miniflare 4.20260714.0 and workerd 1.20260714.1. It shared the machine with other workloads. The [raw measurements](results/capacity.json) include host details, resource samples and both transport trials.

| Durable names | Objects per process | First writes/s | Warm 10-doc calls/s | Reopen checks/s | Sampled peak workerd RSS | Open FDs¹ | Persisted disk | Total wall time |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | 10 | 106 | 2,104 | 846 | 47 MiB | 62 | 0.71 MiB | 0.71 s |
| 100 | 100 | 809 | 2,931 | 1,234 | 80 MiB | 338 | 6.69 MiB | 0.66 s |
| 1,000 | 1,000 | 857 | 3,351 | 1,397 | 351 MiB | 3,038 | 68.60 MiB | 2.96 s |
| 10,000 | 1,000 | 775 | 2,853 | 750 | 352 MiB | 3,038 | 685.91 MiB | 39.16 s |

¹ File descriptors sampled after the first wave of appends. At 1,000 objects, workerd had 1,002 distinct SQLite files open including runtime state. Every object returned the same instance UUID for both writes and a different UUID after restart. This demonstrates reuse across a wave. It does not measure how long an idle object stays resident.

| Names | First write p50 / p95 / p99, ms | Warm append p50 / p95 / p99, ms | Reopen and verify p50 / p95 / p99, ms |
|---:|---:|---:|---:|
| 10 | 90.25 / 93.63 / 93.63 | 4.27 / 4.27 / 4.27 | 11.25 / 11.32 / 11.32 |
| 100 | 19.10 / 24.00 / 26.91 | 4.75 / 7.45 / 7.72 | 12.18 / 18.07 / 21.17 |
| 1,000 | 18.14 / 24.16 / 31.10 | 4.06 / 7.75 / 15.22 | 10.94 / 13.40 / 14.26 |
| 10,000 | 18.76 / 30.32 / 37.85 | 4.66 / 10.20 / 18.90 | 18.33 / 33.06 / 85.34 |

## What was exercised

Each step starts clean. A local Worker routes one call to each named SQLite DO, then a second pass appends ten more documents per key. One transaction per call writes a JSON log batch and the individual documents, each with its key, sequence and 64 filler characters. Every response checks document count, ID sum and batch count. After all writes finish, fresh workerd processes reopen the same directory and return every stored document and log entry for exact comparison. The 10,000-name tier explicitly cycles one process at a time through ten waves of writes and ten waves of verification. It never attempts to keep 10,000 objects resident.

Throughput divides verified calls by time inside the request loops, including client checks. Latencies measure loopback request through JSON response decoding. Wall time includes startup, sampling, shutdown and cleanup. There is one observation per name per phase. The 10-name cold sample includes first-request startup effects. The warm 1,000-name rate is about 33,510 small inserts/s spread across names. It excludes CDC fan-in, Parquet encoding, R2 and queries. Use the separate projection benchmark for that path.

## Reproduction and the failed trial

Run `node capacity.mjs` from this directory on macOS after installing the pinned dependencies. The harness uses loopback HTTP keep-alive, temporary SQLite files, and no provider bindings. Sampled stop thresholds are 384 MiB workerd RSS, 1 GiB temporary disk, critical system memory pressure or 60 seconds per step. Resource checks occur between request chunks, so short peaks may be higher. A run replaces the JSON report.

The first trial used `mf.dispatchFetch` and stopped in the 10,000-name tier with eight fetch failures after 6,758 first writes and 6,000 appends. That Miniflare version sets `options.reset = true` for dispatched requests. A subsequent check found 10,457 loopback sockets in TIME_WAIT and a 16,384-port ephemeral range. Connection churn is a plausible contributor. The original error lacked an errno. The keep-alive rerun opened only 320 TCP connections for the entire 10,000-name tier. The archived `dispatchTrial` preserves the failed run. The optional `--dispatch` flag selects that transport.
