# Placement evidence for the anchor and its children

The [public snapshot](where.json) was fetched **17 December 2026 at 14:28:06 UTC**. All three tracker region pages reported 14:25:03 UTC. The [v3 API](https://where.durableobjects.live/api) supplies an HTTP response date but no sample timestamp. Treat these as adjacent observations. Run `node where.mjs` here for a fresh aggregate with no credentials. The [extractor](where.mjs) saves no addresses, trace bodies, object IDs or request headers.

**Use the observed anchor to choose the comparison row.** [Our test](worker.mjs) asks for `weur`, then the anchor first touches up to four new, unhinted child names, stopping at the first equal colo code. The tracker measures Worker → DO creation. It has no equivalent DO → DO series. In the [completed run](live-1797518243244.json), the anchor and first child both saw AMS via `cf.json`. In a [prior run](live-1797518008614.json) using `cdn-cgi/trace`, an LHR anchor saw AMS and then LHR. That run timed out after placement. Both ingress requests came through CMH. These few attempts cannot estimate a match rate.

| [Western Europe hint](https://where.durableobjects.live/region/weur) destination | Share of hinted observations | Same code from an unhinted Worker there | Other observed destinations |
| --- | ---: | ---: | --- |
| LHR | 26.36% | 91.37% | AMS |
| AMS | 22.04% | 50.90% | LHR, CDG |
| CDG | 20.65% | 64.70% | LHR |
| MAD | 15.40% | 65.00% | MRS, LIS |
| MRS | 9.13% | 19.04% | CDG, MXP |
| LIS | 6.39% | 38.46% | MAD |

The [Eastern North America hint](https://where.durableobjects.live/region/enam) reached EWR, MIA, ATL, IAD and ORD. The [Western North America hint](https://where.durableobjects.live/region/wnam) reached DFW, SJC, LAX, DEN and SEA. The ORD unhinted row showed only ORD, while SEA showed SJC (55.55%) and LAX (44.44%) despite receiving 12.29% of western hinted requests. SFO had no origin row. Missing origins, a sampled row without a local result, and a sampled row with only local results mean different things. None establishes future capacity.

## What the matrix measures

* The [probe](https://github.com/helloimalastair/where-durableobjects-live/blob/630de13869442e61ff1c19d7f45e6e3cb4dcf013/apps/pages/src/lib/genData.ts) records Worker `cf.colo` and a new DO's [outbound trace code](https://github.com/helloimalastair/where-durableobjects-live/blob/630de13869442e61ff1c19d7f45e6e3cb4dcf013/apps/worker/src/DO.ts). Matching codes are evidence of egress proximity. They do not verify physical co-residency, storage placement or legal residency. The recorded time difference ends at the handler timestamp, before trace completion.
* Separate five-minute queries count [unhinted successes by Worker origin](https://github.com/helloimalastair/where-durableobjects-live/blob/630de13869442e61ff1c19d7f45e6e3cb4dcf013/apps/worker/src/cron/colo.ts) and [hinted successes pooled across origins](https://github.com/helloimalastair/where-durableobjects-live/blob/630de13869442e61ff1c19d7f45e6e3cb4dcf013/apps/worker/src/cron/region.ts). Percentages are truncated. The site exposes no per-row counts or failed-attempt denominator. The 636,225 [hourly observations](https://github.com/helloimalastair/where-durableobjects-live/blob/630de13869442e61ff1c19d7f45e6e3cb4dcf013/apps/worker/src/cron/frontpage.ts) include multiple modes.
* Across 286 unhinted origin codes, 31 distinct destinations appeared. Thirty origins included themselves and only nine showed themselves exclusively. The tracker reports 10.83% coverage across observed probe traffic. This is not a capacity inventory. Traffic mix, sampling and shared routing conditions limit extrapolation. Four nearby attempts can be correlated. Reusing the same names in the same namespace revisits existing objects. Record each fresh candidate, miss and error separately. [Cloudflare documents](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint) best-effort placement at first access.

## Outages

At fetch time [Cloudflare's components feed](https://www.cloudflarestatus.com/api/v2/components.json) showed Durable Objects and all 18 selected colos operational. Neither of the two [unresolved incidents](https://www.cloudflarestatus.com/api/v2/incidents/unresolved.json) named Durable Objects in its title or affected components. The tracker's [status overlay](https://github.com/helloimalastair/where-durableobjects-live/blob/630de13869442e61ff1c19d7f45e6e3cb4dcf013/apps/worker/src/cron/status.ts) also consumes Cloudflare status. It adds no independent outage signal. A missed placement alone is insufficient to declare an outage or trigger migration. Correlate actual RPC failures and latency with repeated observations and status history before switching a fenced owner.
