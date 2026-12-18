# A · Make owner writes proportional to pages

17 December 2026 · Prospective experiments · [Seed](SEED.md) · [Scoring](../../../poc/mutation-parquet/handoff/SCORE.md)

**The strongest move is to put a group of independent committed versions and receipts into one SQLite row, then share the cost of indexing those receipts.** A larger RPC alone leaves both uniqueness indexes and the mutable record pointer on every write. At 32 changes per row, four packed rows cost 0.125 writes per change before maintenance. That gives the owner room to absorb real compaction and still aim below 0.4 writes per ordinary edit.

## What we can already count

A local workerd probe with primitives `f0ed1ec` used the actual [owner](../../../../primitives.org.ai/packages/digital-objects/src/durable-worker.ts) and its synchronous transaction. It read the SQL cursor counters after each operation. Reproduction appears below. This is a layout measurement. The access policy, registry, alarms, transport and application reads are outside the probe.

| Operation in order | Rows written | Rows read |
|---|---:|---:|
| First document, including initial state | 5 | 5 |
| Existing document edit | 4 | 6 |
| Add one edge | 5 | 6 |
| Reserve the last item | 6 | 9 |
| Retry that exact order | 0 | 5 |
| Delete with two live edges | 6 | 10 |
| Read head | 0 | 3 |
| Record delivery | 1 | 5 |
| Acknowledge audit and publication | 2 | 6 |
| Inspect five committed versions | 0 | 12 |

The ordinary edit writes three rows for the append and its two uniqueness indexes, plus one for the record pointer. [Cloudflare’s SQL accounting](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) counts index updates. At the [published marginal rates](https://developers.cloudflare.com/durable-objects/platform/pricing/) each row written per mutation costs $1 per million mutations, versus $0.001 per million rows read. Four source writes alone therefore contribute $4 per million edits before requests, reads, storage or recovery. The account invoice includes allowances and billing increments.

If the measured owner share of all-in cost is `s`, an owner improvement of `k` gives at most `1/(1-s+s/k)` overall when the other costs remain fixed. Even a 32× owner improvement requires a 92.9% original owner share to achieve 10× alone. Run each mechanism against the same verified control. Keep the [older burst timings](../../../poc/mutation-parquet/OPTIMIZATION.md) separate.

## Ten experiments

### 1. Commit admitted commands in one SQLite row

The owner executes already available commands in order inside `transactionSync`. A temporary map holds earlier successful transitions so two buyers still compete for the same last item. For each accepted command retain its own sequence, exact input hash, timestamp, immutable result, raw data, content digest, link deltas and preceding digest. Record per-command business rejections separately. Append one framed row and return receipts only after durable success. A storage fault aborts the whole group. The original keys recover individual responses on replay, even when retries regroup.

At 32 admitted successes, one append replaces 32 journal appends. Test 1, 4, 16 and 32 with equal offered times and a bound on bytes. Count occupancy, committed rows, queue age before commit, total request latency and transaction duration. Reject any simulated demand created solely to fill a group. Race a conflicting key at positions 1 and 32, drop the response and restart.

### 2. Replace per-command uniqueness indexes with exact ordered pages

Store two ordered keys for every success, one tagged action plus step and one tagged idempotency key plus step. Both point to the same immutable receipt offset. A memory map checks the current transaction. Each durable run contains full keys in sorted pages, addressed by lower bound. Search every applicable run and compare complete key bytes. Merge runs synchronously at bounded fan-in or stage and flip the replacement manifest atomically. A missing page fails closed.

With 512 keys per page, six rewrites and six retirements of two keys cost approximately `24/512 = 0.047` rows per command for full pages. Count partially filled pages, initial writes, manifests, reads, sorting CPU and temporary occupancy too. Force equal hash prefixes and restart during every run replacement. An old key with changed input must still conflict after a million newer keys.

### 3. Coalesce state changes independently of history

During one transaction, retain every historical version while storing only the final pointer for each distinct typed record. Pack sorted pointer changes into pages for large disjoint sets. Read the newest valid pointer at the committed head. This gives repeated updates to a hot record one pointer update per group, even when the input includes a delete and recreation.

For `n` commands touching `d` records, simple coalescing removes `n-d` pointer writes. A uniform workload with `d=n` immediately identifies the regime where only page packing helps. Exercise deleted, recreated and branch-promoted records. Compare intermediate receipts, latest state, bytes rewritten and restart time.

### 4. Persist small adjacency lists with their record

For small degrees, put the current sorted outgoing list in the existing record-pointer row. Keep individual deltas in every version. Spill large lists into versioned pages by verb and reference. Keep redeemed order claims separately so unlinking a display edge cannot reopen a sale.

The measured two-edge delete can move from six to four writes while the same receipt indexes remain. A one-edge reservation can save one of six. Compare sparse, 32-edge and high-degree records. Meter page churn, CPU and memory at the spill threshold. Verify the exported tombstone enumerates every removed edge exactly once.

### 5. Share immutable identity and payload bytes

Give the owner a versioned dictionary containing immutable route and schema fields. Encode a per-page dictionary for actors, sessions, verbs and repeated content. Keep exact values for changed data and the byte boundaries of every string. A link-only mutation can reference a prior payload in the same bounded page. Reconstruct and verify the complete canonical record before emitting it. Make every archived page independently decodable.

If repeated bytes are fraction `r` of a page, perfect deduplication caps the byte improvement at `1/(1-r)`. Compare tiny edits, high-entropy payloads and repeated long content. Measure actual SQLite growth, compression CPU, cold decode and archive bytes. Reconstruct Unicode, raw whitespace and UInt64 text byte for byte.

### 6. Collapse monotonic cursor updates

The trusted reconciler verifies the contiguous digest first. One guarded UPDATE advances each eligible cursor using its own maximum and leaves untouched columns unchanged. Keep separate calls for independently arriving evidence. Release backlog credit only through the minimum of audited and published.

A delivered interval followed by full acknowledgement falls from three writes to two. A combined proof received first can advance three cursors in one write. At 100 changes per interval the first saving is $0.01 per million changes. Test reversed acknowledgements, lost replies and corrupt historical proofs. Count writes, reads and actual delivery batch sizes.

### 7. Persist exact observation batches

The [gateway](../../../packages/runtime/src/worker.ts) calls [registry observation](../../../packages/runtime/src/registry.ts) after each success. Within a shared admission group send one observation record carrying the full ordered set of timestamps, ingress colos, operation counts and owner epoch. Compress repeats. Preserve retries as attempts and keep route authority independent. Require persistence before acknowledging a group with the same telemetry guarantee.

A group of 32 calls can replace 32 observation RPCs with one. Meter actual index writes, response time, body bytes and delayed duplicate observations. Compare the expanded timeline and inventory with the original calls. A different ingress colo remains a distinct observation.

### 8. End the owner event while retaining delivery responsibility

Keep a durable alarm armed before accepting work. Return an immutable authenticated interval to an already running stateless Worker for the first delivery attempt. Leave pending responsibility with the owner until the sink audit and publication complete. The alarm uses the same journal for recovery. Keep no JS interval or unfinished background event on an idle owner.

[Hibernation eligibility](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) matters even before eviction. At 0.125 GB allocated and $12.50 per million GB-seconds, eliminating 100 ms of otherwise charged active time per isolated change saves at most $0.15625 per million. Overlapping events share duration. Compare sparse and saturated owners using the union of active intervals per physical ID, including extra Worker CPU, alarms and retries. Kill the first delivery process after commit.

### 9. Retire whole audited pages into immutable history

Preserve the same recovery horizon locally. After that horizon, archive complete journal pages with receipts, order claims, schema dictionaries and a checked chain boundary. Verify every byte and exercise reads from the archive before a conditional manifest switch. Keep a local exact key directory. An archive outage makes an ambiguous old retry unavailable. Recheck the route and current head after every asynchronous fetch.

One 128-event retirement can replace 128 row deletions. At 100 changes/s and 1,000 stored bytes per change, one day occupies 8.64 GB before indexes against a [10 GB paid object limit](https://developers.cloudflare.com/durable-objects/platform/limits/). Meter both retained copies, temporary overlap, deletion writes, old-key reads and restoration. Pull one archive page during a retry and verify zero duplicate effects.

### 10. Export high-debt owners at named bookmarks

Use a bookmark-selected SQLite image for a large verified rebuild. Validate the requested bookmark, apply any WAL, check the complete journal and receipts, and replay the live tail into an isolated candidate. Fence externally before considering a restored route. A single image can avoid many source history RPCs. [Prior Semantics.dev evidence](../../../poc/mutation-parquet/export/fork.md) supports explicit bookmark selection. [Observed export throttling](../../../poc/mutation-parquet/export/plan.md) constrains fleet-wide use.

For image size `S`, average mutation bytes `m` and debt `D`, the transfer crossover is `D > S/m`. One million bytes versus 700 bytes per mutation crosses at 1,429 changes. Compare against paged replay of identical history including receipt data. Count starts, throttling, availability wait, retained images, retries, CPU, transfer and paid usage. Keep unknown export fees explicit.

## Decision

Screen cursor batching first as a cheap calibration. Then implement the grouped append, exact receipt pages and state coalescing together in an isolated owner variant. Preserve component meters and identical public operations. Require three full compaction cycles, interrupted publication, stale-session retries and an independent cold rebuild before promoting a local result to hosted comparison. A qualifying result still requires a matched hour-long end-to-end trial under the shared scorer.

<details>
<summary>Reproduce the local SQL counters</summary>

Run from `packages/runtime` after building the sibling `digital-objects` package. The ephemeral subclass admits only synthetic calls in a local process.

```sh
node --input-type=module-typescript <<'TYPESCRIPT'
import {build} from 'esbuild'
import {Miniflare} from 'miniflare'
const source = `
import {DurableOwner} from 'digital-objects/durable-worker'
export class Probe extends DurableOwner {
  protected async authorize(){}
  async trial() {
    const sql = this.ctx.storage.sql
    const raw = sql.exec.bind(sql)
    const records:{sql:string,cursor:any}[]=[]
    Object.defineProperty(sql,'exec',{value:(query:string,...args:any[]) => {
      const cursor = raw(query,...args)
      records.push({sql:query,cursor})
      return cursor
    }})
    const r = {tenant:'shop',env:'pilot',ns:'prints.example/gallery',branch:'main',variant:'control',owner:'posters',obj:this.ctx.id.toString(),gen:1,epoch:1}
    const cmd=(a:string)=>({actor:'clerk',session:'s',type:'Edition',id:'1',act:a,key:a,step:0,event:a})
    const link={verb:'about',ref:'https://schema.org.ai/Dataset',deleted:0}
    const cases = [
      {...cmd('initial'),data:'{"remaining":2,"next":1}'},
      {...cmd('edit'),data:'{"remaining":1,"next":1}'},
      {...cmd('link'),rels:[link]},
      {...cmd('reserve'),reserve:{order:'order:42'}},
      {...cmd('reserve'),reserve:{order:'order:42'}},
      {...cmd('remove'),deleted:1}
    ]
    const result=[]
    function collect(op:string) {
      result.push({op,rows:records.reduce((n,x)=>n+x.cursor.rowsWritten,0),
        reads:records.reduce((n,x)=>n+x.cursor.rowsRead,0),
        writes:records.filter(x=>x.cursor.rowsWritten).map(x=>[x.sql.split('(')[0],x.cursor.rowsWritten])})
      records.length=0
    }
    for(const c of cases) {
      await this.mutate(r,c)
      collect(c.act)
    }
    const head=await this.head(r)
    collect('head')
    await this.delivered(r,head)
    collect('delivered')
    await this.ack(r,head)
    collect('ack')
    await this.inspect(r)
    collect('inspect')
    return result
  }
}
export default { async fetch(_req:Request,env:any) {
 return Response.json(await env.OWNERS.getByName('probe').trial())
}}
`
const bundle = await build({stdin:{contents:source,resolveDir:process.cwd(),loader:'ts'},bundle:true,external:['cloudflare:*','node:*'],write:false,format:'esm',platform:'neutral'})
const mf = new Miniflare({script:bundle.outputFiles[0].text,modules:true,host:'127.0.0.1',port:0,cf:false,compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat'],durableObjects:{OWNERS:{className:'Probe',useSQLite:true}}})
try { console.log(await (await mf.dispatchFetch('http://localhost/')).text()) } finally {await mf.dispose()}
TYPESCRIPT
```

</details>
