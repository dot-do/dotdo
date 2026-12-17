import { encode, putSegment, validate } from '../projector.mjs'
import { check } from '../shared.mjs'

export const limits = { input: 512, page: 64, fanIn: 8, segment: 1024, edgesPerId: 64 }
const compare = (a, b) => a < b ? -1 : Number(a > b)
export const order = (a, b) => compare(a.id, b.id) || b.gen - a.gen || b.seq - a.seq
const edgeOrder = (a, b) => compare(a.verb, b.verb) || compare(a.ref, b.ref)

// Inputs are immutable pages from a validated, complete source cut. Scratch
// runs are local to the DO and can always be discarded and rebuilt.
export class Sort {
  constructor(sql) {
    this.sql = sql
    this.serial = 0
    this.live = this.pending = this.scratch = 0
    this.stats = {
      peakInputRows: 0, peakRowSlots: 0, maxSegmentBytes: 0, peakScratchBytes: 0,
      inputPages: 0, inputBytes: 0, spillPages: 0, spillBytes: 0, readPages: 0,
      readBytes: 0, spillSqlWrites: 0, passes: 0,
    }
  }

  // Count live row slots in input pages, spill buffers and pending output.
  // A shared row referenced by two buffers counts twice. This is not heap size.
  track(input, output = 0) {
    this.live += input
    this.pending += output
    this.stats.peakInputRows = Math.max(this.stats.peakInputRows, this.live)
    this.stats.peakRowSlots = Math.max(this.stats.peakRowSlots, this.live + this.pending)
  }

  *pages() {
    for (const { body } of this.sql.exec('SELECT body FROM inbox ORDER BY page')) {
      this.stats.inputPages++
      this.stats.inputBytes += body.length // synthetic ASCII only
      yield JSON.parse(body)
    }
  }

  spill(rows) {
    const run = { id: ++this.serial, pages: 0, bytes: 0 }
    let buffer = []
    const flush = () => {
      const body = JSON.stringify(buffer)
      this.stats.spillSqlWrites += this.sql.exec('INSERT INTO scratch VALUES(?,?,?)',
        run.id, run.pages++, body).rowsWritten
      run.bytes += body.length
      this.scratch += body.length
      this.stats.peakScratchBytes = Math.max(this.stats.peakScratchBytes, this.scratch)
      this.stats.spillPages++
      this.stats.spillBytes += body.length
      this.track(-buffer.length)
      buffer = []
    }
    for (const row of rows) {
      buffer.push(row)
      this.track(1)
      if (buffer.length === limits.page) flush()
    }
    if (buffer.length) flush()
    return run
  }

  *scan(run) {
    for (let i = 0; i < run.pages; i++) {
      const { body } = this.sql.exec('SELECT body FROM scratch WHERE run=? AND page=?', run.id, i).one()
      this.stats.readPages++
      this.stats.readBytes += body.length
      const page = JSON.parse(body)
      this.track(page.length)
      yield* page
      this.track(-page.length)
    }
    this.stats.spillSqlWrites += this.sql.exec('DELETE FROM scratch WHERE run=?', run.id).rowsWritten
    this.scratch -= run.bytes
  }

  *merge(runs) {
    const inputs = runs.map(run => this.scan(run))
    const heads = inputs.map(stream => stream.next())
    while (true) {
      let best = -1
      for (const [i, head] of heads.entries()) {
        if (!head.done && (best < 0 || order(head.value, heads[best].value) < 0)) best = i
      }
      if (best < 0) break
      yield heads[best].value
      heads[best] = inputs[best].next()
    }
  }

  *sorted(mode) {
    if (mode === 'whole') {
      const rows = []
      for (const page of this.pages()) {
        rows.push(...page)
        this.track(page.length)
      }
      yield* rows.sort(order)
      this.track(-rows.length)
      return
    }
    check(mode === 'merge', 'invalid mode')
    let runs = []
    for (const rows of this.pages()) {
      this.track(rows.length)
      runs.push(this.spill(rows.sort(order)))
      this.track(-rows.length)
    }
    // Only the final pass feeds the encoder. Earlier passes collapse groups
    // of at most eight runs, bounding decoded pages even for larger jobs.
    while (runs.length > limits.fanIn) {
      this.stats.passes++
      const next = []
      for (let i = 0; i < runs.length; i += limits.fanIn) {
        next.push(this.spill(this.merge(runs.slice(i, i + limits.fanIn))))
      }
      runs = next
    }
    this.stats.passes++
    yield* this.merge(runs)
  }

  async publish(files, mode, pages = [this.sorted(mode)]) {
    const parts = { docs: [], rels: [] }
    const docs = [], rels = [], edges = new Map()
    const flush = async (table, rows) => {
      const file = await putSegment(files, encode(rows), rows.length)
      parts[table].push(file)
      this.stats.maxSegmentBytes = Math.max(this.stats.maxSegmentBytes, file.size)
      this.track(0, -rows.length)
      rows.length = 0
    }
    let prev
    const finishEdges = async () => {
      const sorted = [...edges.values()].sort(edgeOrder)
      edges.clear()
      for (const row of sorted) {
        rels.push(row)
        if (rels.length === limits.segment) await flush('rels', rels)
      }
    }
    for await (const page of pages) for (const input of page) {
      const { edges: changes, ...row } = validate(input)
      const { ns, branch, id, type, gen, seq } = row
      check(!prev || order(prev, row) < 0, 'unordered or duplicate version')
      if (prev?.id !== id) {
        if (edges.size) await finishEdges()
        docs.push(row)
        this.track(0, 1)
        if (docs.length === limits.segment) await flush('docs', docs)
      } else check(prev.type === type && prev.obj === row.obj, 'ambiguous owner or type')
      // Newest document and newest explicit operation for each edge win
      // independently. An omitted edge carries forward its previous operation.
      for (const [verb, ref, deleted] of changes) {
        const key = verb + '\0' + ref
        if (edges.has(key)) continue
        check(edges.size < limits.edgesPerId, 'split high-degree id')
        edges.set(key, { ns, branch, id, dir: 'out', verb, ref, type, gen, seq, deleted })
        this.track(0, 1)
      }
      prev = { id, type, gen, seq, obj: row.obj }
    }
    if (edges.size) await finishEdges()
    if (docs.length) await flush('docs', docs)
    if (rels.length) await flush('rels', rels)
    check(!this.live && !this.pending && !this.scratch, 'undrained buffers')
    return { parts, stats: this.stats }
  }
}

export class Sorter {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
    this.sql = ctx.storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS inbox (page INTEGER PRIMARY KEY, body TEXT);
      CREATE TABLE IF NOT EXISTS scratch (run INTEGER, page INTEGER, body TEXT, PRIMARY KEY(run,page)) WITHOUT ROWID`)
  }

  async fetch(request) {
    const { FILES, LOW, HIGH } = this.env
    const mode = new URL(request.url).pathname.slice(1)
    if (mode === 'stage') {
      const body = await request.text()
      check(body.length <= 1 << 20, 'oversized page')
      const rows = JSON.parse(body)
      check(rows.length && rows.length <= limits.input, 'invalid page')
      for (const { ns, branch, obj, id } of rows) {
        check(ns === 'sort.example' && branch === 'main' && /^s\d{3}$/.test(obj) &&
          LOW <= obj && obj < HIGH && id.startsWith(obj + ':'), 'wrong owner or lane')
      }
      this.sql.exec('INSERT INTO inbox(body) VALUES(?)', body)
      return Response.json(rows.length)
    }
    return this.ctx.blockConcurrencyWhile(async () => {
      this.sql.exec('DELETE FROM scratch')
      return Response.json(await new Sort(this.sql).publish(FILES, mode))
    })
  }
}

export default {
  async fetch(request, env) {
    try { return await env.SORTERS.getByName('sort.example/main').fetch(request) }
    catch (err) { return new Response(err.message, { status: 400 }) }
  },
}
