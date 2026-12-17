# How do we cut cost and latency and grow throughput by orders of magnitude?

December 17, 2026 · Generative exploration

A mutation stream already exists independently of requests and telemetry. One log can serve current state, full-fidelity replay, global reverse links and public snapshots. Every extra copy and coordination round has a price. The opportunity is to eliminate repeated work while preserving the same answer at a named version.

## Starting point

The [prototype](../../../poc/mutation-parquet/README.md) uses source outboxes, ordered Parquet parts, conditional heads and a separately compacted reverse list. [Local and cloud measurements](../../../poc/mutation-parquet/OPTIMIZATION.md) include 100 owners and a shared target. [Transport tests](../../../poc/mutation-parquet/transport/README.md) distinguish producer acceptance, verified replay and publication. A prior [Semantics ramp](../../../../sb-pocs/poc/results/pipelines-rate-ramp.md) showed downstream throughput diverging from acknowledgement. Evaluate alternatives at equal consistency, privacy, payload entropy, retention and freshness. Compare against the strongest relevant control. Flag projections, synthetic simulations and observations individually.

| Lens | Discipline and vocabulary | Unit | Success |
|---|---|---|---|
| A | Edge distribution · immutable releases, cache keys, URL routing, client indexes | Public point lookup | Deliver 99% of eligible exact answers with zero dynamic invocations |
| B | Distributed scheduling · credits, work stealing, rendezvous, deadlines | Active publication epoch | Sustain 10× verified publication rate at bounded backlog |
| C | Information theory · dictionaries, entropy, references, deduplication | Recoverable source change | Reduce chargeable bytes per replayable mutation at least 10× |
| D | Database indexing · postings, selectivity, partitions, merge cursors | Pinned graph query | Read 10× fewer ranges at equal completeness |

A covers delivery of precomputed public bytes. B covers allocation of compute over time. C covers representation of the source log. D covers the query algorithm over private data. Each of the six pairs has different terms, a distinct unit and a separate outcome metric.

Ideas in the four lens documents describe proposed designs in present tense. Only results with a linked test receipt establish measurements.
