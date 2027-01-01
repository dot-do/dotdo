# A · Publish a complete public answer space

**I’d make an exact public lookup a property of a release.** The release gives every possible identifier a destination, including identifiers that have never existed. A client holding one trusted root can answer every eligible lookup with at most one ordinary static file after loading its directory. A repeat lookup can stay on device. This works for a uniform distribution as well as a popular catalog with a long tail.

My highest-leverage move is **a complete directory of small immutable pages**. A popular-key cache buys the traffic share of its winners. A complete directory buys the whole distribution, including cold keys, deletes, typos and invented IDs. Popularity then determines bytes and round trips. Correctness comes from the release.

## The score

The unit is one public point lookup at a named version. Before the trial, freeze the eligible population by public schema, approved namespace and branch, client capability, retention agreement and required freshness. Include absent IDs. Record eligible share of total traffic separately. A success returns the same projected fields or the same absence as the pinned oracle within the freshness contract, with zero Worker, dispatch Worker, Snippet, DO or application-origin invocations. Count dynamic bootstrap work against every lookup that depends on it. Target at least 99 successes per 100 eligible attempts, with 100% correctness for delivered answers.

The [local experiment](../../../poc/mutation-parquet/public/run.mjs) compiled two generations from synthetic Parquet and served both through Miniflare’s asset router. A Worker holding the exact result map in memory provided a strong control. The [receipt](../../../poc/mutation-parquet/public/results.json) covers a deterministic Zipf trace of 2,048 queries. All 1,580 hits and 468 misses matched. The static path triggered zero user Worker responses, detected through a marker on every Worker branch.

| Session policy | Worker requests / body bytes | Static requests / body bytes |
|---|---:|---:|
| Keep only the trusted directory | 2,048 / 58,556 | 2,049 / 846,001 |
| Keep all fetched results or files | 910 / 27,161 | 311 / 180,607 |

The static totals include a 22,153-byte directory. Session caching reduced network requests by 66% compared with the equally cached Worker. It still transferred 6.65× the response body bytes. That gives the compiler its next objective. These are local counts, with a preselected root, plain JSON bodies and synthetic demand. The following ten designs describe what we build from that evidence.

## 1. Give every key an address

The publisher divides the approved corpus by the first byte of SHA-256 over the exact UTF-8 ID. It emits a complete directory of 256 page hashes, including a shared hash for empty pages. An exact table in the directory assigns selected keys their own files. The client checks that table first, then chooses one page. Within a page it compares full IDs. Hash collisions therefore share a destination safely.

**Lever.** Every possible input selects an existing asset. **Unlock.** A missing document costs the same bounded lookup as a hit. The SDK can answer “absent at generation G” from a complete page.

## 2. Compile only what the public may retain

The compiler starts from one verified [published source vector](../../../poc/mutation-parquet/README.md). It merges replacements within each approved scope before applying the tombstone and public type checks. It constructs new records from an explicit field list. The demonstration publishes only Place ID and name. Internal content, relationship destinations and source identity stay on the private side. Only data approved for durable public retention enters a release.

**Lever.** Approval covers every byte any client can enumerate. **Unlock.** A browser can safely cache all neighbors on a page. A release receipt binds the public schema, source version and output digests for independent comparison.

## 3. Turn the hottest answers into ordinary links

The compiler writes the canonical projected JSON for each selected answer at a URL like `/objects/<sha256>.json`. The site generator puts that URL into public catalog links, embeds and feed entries. A reader following a link already has its immutable address. A direct [asset-first route](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/) serves the file. The URL carries the content identity in its path, with HTML rewriting disabled for data.

**Lever.** A link transports the index decision alongside the reference. **Unlock.** Plain HTTP clients and crawlers receive exact answers in one request without a JavaScript SDK or directory download.

## 4. Price each promotion in saved bytes

The release builder replays a held-out popularity trace against candidate layouts. It scores each singleton by expected page bytes avoided across sessions, subtracting the extra directory bytes delivered to every client, the value of neighboring hits lost by splitting the page and a charge per occupied file slot. It reranks after each split. In the fixture, 62 surviving promoted keys served 748 requests. The pages supplied the other 1,300 answers.

**Lever.** The objective reflects distinct sessions and shared reads as well as frequency. **Unlock.** A burst of one-off requests for adjacent places can favor retaining a shared page even when every place is popular. The same planner can minimize metered mobile bytes or cold-start fetches.

## 5. Make absence reusable on device

The SDK validates the selected page against its hash and stores it by digest in browser storage. It builds an exact in-memory index on first use. One verified page answers subsequent positive and negative queries in its prefix. Every answer carries its pin. A corrupt or unavailable file triggers an explicit retrieval error and a retry against another authorized mirror. A verified empty page supplies an immediate negative.

**Lever.** The cache covers a region of possible requests, including unseen IDs. **Unlock.** Offline clients can distinguish proven absence from a page they still need to fetch.

## 6. Let generations share almost everything

The publisher stages immutable objects first. It verifies all referenced digests, then releases one signed root through the static site shell. The signature binds scope, schema, monotonically increasing version, validity window and directory digest. A client pins one root for a session. A new deployment retains the union of objects referenced by supported roots. Rollback publishes a new version pointing at known-good bytes.

**Lever.** One pointer determines the entire visible release. **Unlock.** A client can carry cached pages across generations. In the [fixture](../../../poc/mutation-parquet/public/results.json), changing one name, deleting one hot key and withdrawing another by type added two files, the replacement value and a new directory. The prior pin still returned its original answers.

## 7. Split the directory around the device

A mobile shell embeds only the hot links and the first level of the directory. A desktop sync client fetches the full directory once. Dense regions split by further hash bits until each page fits the chosen byte budget. The builder compares 4, 16 and 64 KiB targets with the same trace. [Workers static assets return whole files for Range requests](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/), so each transfer unit gets its own URL.

**Lever.** Page size is the actual transfer size. **Unlock.** The planner can place a strict ceiling on cold reads and trade one small directory fetch for a smaller bootstrap on constrained devices.

## 8. Put tenants on the right host

The platform deploys [assets with user Workers](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/static-assets/) for branded sites. For the zero-invocation tier it also publishes the public objects on a dedicated direct asset hostname. Branded pages link to that hostname. Any request traversing [dynamic dispatch](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/dynamic-dispatch/) enters a separate measured tier.

**Lever.** The publication tool chooses routing once for each class of URL. **Unlock.** Many tenant sites reuse identical approved bytes while keeping independent release roots. [Workers for Platforms pricing](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/pricing/) starts at $25/month with 20 million requests included and charges one request across the dispatch chain.

## 9. Use Snippets for compatibility

A small Snippet maps an old public URL into a release-specific destination, or reads one small page for a legacy client. The response includes a canonical static link that newer clients retain. Measure these calls separately as dynamic work. The [Enterprise lab](../../../../sb-pocs/poc/results/snippet-enterprise.md) observed generous runtime behavior and a strict 32,768-byte package boundary. Build against the [published envelope](https://developers.cloudflare.com/rules/snippets/) of 5 ms, 2 MB, 32 KB and five Enterprise subrequests.

**Lever.** One compatibility request teaches a client the direct route. **Unlock.** Existing URLs survive migrations while repeat traffic moves to the exact same immutable bytes as native clients.

## 10. Publish a cost and correctness receipt with every release

The release job counts all retained files against [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) of 20,000 per Free version or 100,000 per Paid version and 25 MiB per file. It reports version overlap, bytes per cold and returning user, exact negatives and invocation counts. [Static asset requests and storage](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) carry no additional charge. At [Workers marginal rates](https://developers.cloudflare.com/workers/platform/pricing/), avoiding 990 million otherwise billable requests at 1 CPU ms each saves about $316.80 before build and delivery overheads.

**Lever.** The release earns its place on real query distributions. **Unlock.** Replay an approved week of traffic tomorrow, hold back the final day, and compare direct singletons, pages and a fully cached Worker against the same oracle. Publish the smallest layout that clears 99%, preserves freshness and meets the device byte budget.

Run `node --test public/point.test.mjs` and `node public/run.mjs` from [the POC](../../../poc/mutation-parquet/README.md) with dependencies installed and loopback available.
