import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { Miniflare, Response } from 'miniflare'
import snippet from './colo-snippet.mjs'

const scope = JSON.stringify({ ns:'tenant.invalid', branch:'main', object:'dataset-17', schema:1 })

async function bundle() {
  const { outputFiles } = await build({ absWorkingDir:import.meta.dirname, entryPoints:['worker.mjs'],
    bundle:true, format:'esm', write:false, external:['cloudflare:workers'] })
  return outputFiles[0].text
}

test('managed observations follow demand, eviction and restart without changing the owner', async () => {
  const persist = await mkdtemp(join(tmpdir(), 'mobility-location-'))
  let colo = 'ORD', mf
  const calls = []
  const options = {
    name:'location', host:'127.0.0.1', port:0, cf:false, modules:true, compatibilityDate:'2026-07-01',
    script:await bundle(), bindings:{ ROLE:'managed', LIVE:true, KEY:randomBytes(32).toString('hex') },
    durableObjects:{ PROBES:{ className:'Probe', useSQLite:true } }, durableObjectsPersist:persist,
    outboundService(req) {
      calls.push(req.url)
      if (req.url !== 'https://workers.cloudflare.com/cf.json') return new Response(null, { status:403 })
      return Response.json({ colo })
    }
  }
  async function call(action, args = {}) {
    const res = await mf.dispatchFetch('http://local.test/apply', { method:'POST',
      body:JSON.stringify({ scope, epoch:1, namespaceKey:'mock-managed', action, ...args }) })
    assert.equal(res.status, 200)
    const result = await res.json()
    assert(!result.rejected, action+' rejected: '+result.rejected)
    return result
  }
  // Constructor reports run in waitUntil. Only read the catalog while waiting.
  async function waitForWake() {
    for (let attempt=0; attempt<100; attempt++) {
      const current = await call('inventory')
      if (current.route.observed === colo && current.route.evidence === 'cf.json/wake') return current
      await delay(20)
    }
    assert.fail('Missing automatic wake observation for '+colo)
  }
  try {
    mf = new Miniflare(options)
    const first = await call('identify')
    await call('register', { proof:first })
    await call('activate', { proof:await call('switch', { ready:await call('bootstrap') }) })
    await call('write', { rows:[{ op:'1', id:'doc', body:'persisted', refs:['target'] }] })
    const state = await call('read')
    assert.equal(state.image.high, 1)
    const initial = await call('inventory')
    assert.equal(initial.route.observed, 'ORD')
    assert.equal(initial.route.physical, first.payload.physical)

    colo = 'EWR'
    const late = await call('identify') // hold until after the two wake reports
    await delay(5)
    colo = 'LHR'
    const demand = await call('identify')
    await call('observe', { proof:demand })
    assert.equal((await call('inventory')).route.observed, 'LHR')

    colo = 'AMS'
    await mf.unsafeEvictDurableObject('location', 'Probe', { name:'origin' })
    assert.deepEqual(await call('read'), state)
    const evicted = await waitForWake()
    assert.equal(evicted.route.physical, first.payload.physical)
    await mf.dispose()
    mf = new Miniflare(options)
    colo = 'CDG'
    assert.deepEqual(await call('inventory'), evicted)
    assert.deepEqual(await call('read'), state)
    const woke = await waitForWake()
    await call('observe', { proof:late })
    await call('observe', { proof:late })
    const final = await call('inventory')
    assert.deepEqual(final.route, woke.route)
    assert.deepEqual(final.entries, [woke.route])
    const identity = ({ observed, observedAt, evidence, ...rest }) => rest
    assert.deepEqual(identity(final.route), identity(initial.route))
    assert.deepEqual(final.observations.map(o=>[o.observed,o.evidence]), [
      ['ORD','cf.json/demand'], ['EWR','cf.json/demand'], ['LHR','cf.json/demand'],
      ['AMS','cf.json/wake'], ['CDG','cf.json/wake']
    ])
    assert(final.observations.every(o=>o.physical===first.payload.physical && o.epoch===1))
    assert.equal(final.route.observedAt, final.observations.at(-1).measured)
    assert.deepEqual(calls, Array(5).fill('https://workers.cloudflare.com/cf.json'))
  } finally {
    await mf?.dispose()
    await rm(persist, { recursive:true, force:true })
  }
})

test('managed DO sends pseudonymous activity privately and only a bare location GET to the Snippet', async t => {
  const KEY = randomBytes(32).toString('hex'), TELEMETRY_KEY = randomBytes(32).toString('hex')
  const COLO_URL = 'https://probe.invalid/v1/colo', namespaceKey = 'private-managed-fixture'
  const probes = [], batches = []
  const base = { modules:true, compatibilityDate:'2026-07-01' }
  const mf = new Miniflare({ host:'127.0.0.1', port:0, cf:false, workers:[{
    ...base, name:'location', script:await bundle(),
    bindings:{ ROLE:'managed', LIVE:true, KEY, TELEMETRY_KEY, COLO_URL },
    durableObjects:{ PROBES:{ className:'Probe', useSQLite:true } },
    serviceBindings:{ TELEMETRY:'collector' },
    async outboundService(req) {
      const publicRequest = { url:req.url, method:req.method, headers:[...req.headers], body:await req.text() }
      probes.push(publicRequest)
      const res = await snippet.fetch({ ...publicRequest, cf:{ colo:'MAD' } })
      return new Response(await res.text(), { status:res.status, headers:[...res.headers] })
    }
  }, {
    ...base, name:'collector',
    // Model only Pipeline.send(batch), via a local workerd RPC service.
    script:`import { WorkerEntrypoint } from 'cloudflare:workers'
      export default class extends WorkerEntrypoint {
        async send(batch) {
          await this.env.CAPTURE.fetch('https://private.invalid/', {method:'POST', body:JSON.stringify(batch)})
        }
      }`,
    outboundService:() => new Response(null, { status:403 }),
    serviceBindings:{ CAPTURE:async req => { batches.push(await req.json()); return new Response(null) } }
  }] })
  t.after(() => mf.dispose())
  async function call(action, args={}) {
    const res = await mf.dispatchFetch('http://local.test/apply', { method:'POST',
      headers:{ authorization:'Bearer private-request-marker' },
      body:JSON.stringify({ scope, namespaceKey, epoch:1, action, ...args }) })
    assert.equal(res.status, 200)
    return res.json()
  }
  const identity = await call('identify')
  assert.equal(identity.payload?.evidence, 'snippet/demand')
  assert.equal(identity.payload.observed, 'MAD')
  const physical = identity.payload.physical
  const write = await call('write', { rows:[{ op:'1', id:'private-doc', body:'private-body', refs:[] }] })
  assert.equal(write.rejected, 'inactive-or-stale')
  assert.equal((await call('identify')).payload.physical, physical)
  for (let i=0; i<100 && batches.length<2; i++) await delay(20)
  assert.deepEqual(batches.map(b=>b.length), [1,1])
  const events = batches.flat()
  const tag = (kind,id) => createHmac('sha256',TELEMETRY_KEY).update(JSON.stringify([kind,id])).digest('hex').slice(0,32)
  assert.notEqual(events[0].id, events[1].id)
  for (const e of events) {
    assert.equal(e.object_tag, tag('object',scope))
    assert.equal(e.owner_tag, tag('owner',[scope,physical]))
    assert.deepEqual([e.version,e.epoch,e.reason,e.colo], [1,1,'demand','MAD'])
  }
  assert.deepEqual(events.map(e=>[e.requests,e.write_attempts,e.errors]).sort(), [[0,0,0],[1,1,1]])
  assert.equal(probes.length, 2)
  for (const p of probes) assert.deepEqual([p.url,p.method,p.body], [COLO_URL,'GET',''])
  for (const secret of [physical, KEY, TELEMETRY_KEY, namespaceKey, 'tenant.invalid', 'dataset-17',
    'private-doc', 'private-body', 'private-request-marker'])
    assert(!JSON.stringify([probes,events]).includes(secret), 'private value escaped')
  for (const e of events) for (const id of [e.id,e.owner_tag,e.object_tag])
    assert(!JSON.stringify(probes).includes(id), 'event identifier exposed to probe')
})
