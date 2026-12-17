# Exact public lookups from static files

From the POC directory with dependencies installed and local loopback available, run

```sh
node --test public/point.test.mjs
node public/run.mjs
```

[The runner](run.mjs) builds two synthetic Parquet snapshots, promotes the public Place ID and name only, then writes immutable JSON documents and pages to a fresh temporary directory. The Miniflare asset router serves that directory beside a dynamic Worker holding a complete independent answer map in memory. Every user Worker response carries a marker, including its fallback for missing files. A known root digest bootstraps each client. The experiment measures neither distribution of the root nor request latency.

One manifest contains the exact hot-key set and all 256 page hashes. Both hot documents and pages are hashed by content. Every other key maps to the page specified by the first byte of the SHA-256 of its raw ID. A verified page missing the full identifier proves absence at that generation. A missing or corrupt file raises an error. The old version remains readable.

[The receipt](results.json) reports one 2,048-query trace after checking all 4,096 fixture IDs offline. Every tenth query targets an absent ID. The others follow a deterministic Zipf distribution over the original population, including withdrawn keys. Cache-disabled runs load the directory once. Cache-enabled runs additionally memoize complete response bodies by URL for both approaches. Body byte totals exclude headers and compression. The static count charges one directory fetch to each run. Separate compatibility, corruption and missing-file checks are outside the workload.

Only synthetic data is eligible. Any published page is readable in full, including neighboring keys and all retained versions. The [edge distribution proposal](../../../docs/brainstorms/2026-12-17-mutation-scale/lens-A-edge-distribution.md) describes version distribution, upload budgets and deployment choices. The runner models a direct asset hostname in local workerd. It makes no hosted changes or claims about dispatch pricing.
