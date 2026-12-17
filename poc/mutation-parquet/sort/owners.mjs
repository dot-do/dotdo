import assert from 'node:assert/strict'
import { cpus } from 'node:os'
import { bundle, data, lane, oracle, owners, verify } from './run.mjs'

const script = await bundle('export { default, Source, Concatenator, Sorter } from "./owner-worker.mjs"')
const durableObjects = {
  SOURCES: { className: 'Source', useSQLite: true },
  WRITER: { className: 'Concatenator', useSQLite: true },
}

async function trial(input, expected, count) {
  const WIDTH = input.length / owners
  const config = { script, durableObjects, bindings: { WIDTH } }
  const lanes = []
  const pages = Map.groupBy(input, row => row.obj)
  const run = mode => Promise.all(lanes.map(lane => lane.run(mode)))
  const files = replies => replies.flatMap(r => [...r.parts.docs, ...r.parts.rels])
  const hashes = replies => files(replies).map(file => file.name)
  const sum = values => values.reduce((a, b) => a + b, 0)
  try {
    for (let i = 0; i < count; i++) lanes.push(await lane(i, count, input, config))
    const bad = pages.get('s000')
    await assert.rejects(lanes[0].run('owner-local'), /missing owner/)
    await assert.rejects(lanes[0].run('owner-stage', bad.slice(1)), /incomplete/)
    await assert.rejects(lanes[0].run('owner-stage', [...bad.slice(1), bad[1]]), /invalid position/)
    await assert.rejects(lanes[0].run('owner-stage', [{ ...bad[0], id: 's001:x' }, ...bad.slice(1)]), /wrong owner/)
    await Promise.all(lanes.map(async lane => {
      for (const [obj, page] of pages) {
        if (obj < lane.low || obj >= lane.high) continue
        assert.ok(page.some((row, i) => i > 0 && page[i - 1].id > row.id), 'expected unordered source')
        assert.equal(await lane.run('owner-stage', page), WIDTH)
      }
    }))

    const whole = await run('whole'), manifest = hashes(whole)
    assert.deepEqual(hashes(await run('merge')), manifest)
    const result = { count: input.length, owners, perOwner: WIDTH, lanes: count,
      parquetPuts: manifest.length, parquetBytes: sum(files(whole).map(p => p.size)) }
    const times = { local: [], rpc: [] }
    for (let round = 0; round < 4; round++) {
      for (const mode of round % 2 ? ['rpc', 'local'] : ['local', 'rpc']) {
        const start = performance.now()
        const replies = await run('owner-' + mode)
        const elapsed = performance.now() - start
        if (round) times[mode].push(+elapsed.toFixed(2))
        assert.deepEqual(hashes(replies), manifest)
        if (round !== 3) continue
        await verify(lanes, replies, expected)
        const stats = replies.map(r => r.stats)
        assert.ok(stats.every(s => s.peakInputRows === WIDTH && s.spillSqlWrites === 0 && !s.readBytes && !s.spillBytes))
        assert.equal(sum(stats.map(s => s.inputPages)), owners)
        const inputBytes = sum(stats.map(s => s.inputBytes))
        assert.equal(inputBytes, sum([...pages.values()].map(rows => Buffer.byteLength(JSON.stringify(rows)))))
        result[mode] = {
          ms: times[mode], medianMs: times[mode].toSorted((a, b) => a - b)[1],
          peakWriterInputRows: WIDTH, peakWriterRowSlots: Math.max(...stats.map(s => s.peakRowSlots)),
          sqliteReads: owners, sqlitePayloadBytes: inputBytes, scratchWrites: 0,
          sourceCalls: mode === 'rpc' ? owners : 0, sourceResponseBytes: mode === 'rpc' ? inputBytes : 0,
        }
      }
    }
    return result
  } finally { await Promise.all(lanes.map(lane => lane.close())) }
}

const trials = []
for (const count of [5000, 20000]) {
  const input = data(count), expected = oracle(input)
  for (const lanes of [1, 4]) {
    console.error('Owner-prefix experiment', count, lanes)
    trials.push(await trial(input, expected, lanes))
  }
}
console.log(JSON.stringify({
  node: process.version, cpu: cpus()[0].model, runtime: 'Local Miniflare with one workerd process per lane',
  timing: 'Unordered SQLite owner pages to final Snappy Parquet PUTs. Sorting timed in both paths. RPC includes source reads, sort, transport and decode. One warm-up then three runs per mode. Staging and verification excluded.',
  checks: 'Rejected missing owner, incomplete cut, duplicate position and wrong prefix. All ordered file hashes matched both baseline paths. Final readback matched full oracle.',
  trials,
}, null, 2))
