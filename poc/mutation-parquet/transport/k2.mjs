// node transport/k2.mjs --semantics. Explicitly authorized live run only.
// https://developers.cloudflare.com/k2/get-started/
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { event } from './k2-fixture.mjs'
import { buildWorker } from '../build.mjs'
import { session } from './pipeline-session.mjs'

const rows = 5000
const validId = id => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id)
const endpoint = id => 'https://' + id + '.k2.cloudflarestorage.com'
const settings = { retention_seconds: 3600, http: { enabled: true, authentication: true }, worker_binding: { enabled: false } }
class Invalid extends Error {}
function check(value, message) { if (!value) throw new Invalid(message) }

// Only status codes, operation labels and counts are written to the receipt.
function client(token, receipt, send) {
  return async (label, url, method = 'GET', body) => {
    const response = await send(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    })
    const key = label + ' ' + response.status
    receipt.http[key] = (receipt.http[key] || 0) + 1
    const data = await response.json().catch(() => null)
    if (!response.ok || data?.success !== true) {
      const codes = [data?.errors, data?.error].flat().map(e => e?.code).filter(Number.isSafeInteger)
      receipt.failures.push({ label, status: response.status, codes })
      const definite = typeof data?.success === 'boolean' || (response.status >= 400 && response.status < 500)
      throw Object.assign(Error(label), { definite })
    }
    if (label === 'list') {
      const items = data.result
      check(Array.isArray(items) && (data.result_info?.total_count ?? items.length) === items.length &&
        items.every(s => validId(s?.id) && typeof s.name === 'string') &&
        new Set(items.map(s => s.id)).size === items.length && new Set(items.map(s => s.name)).size === items.length,
        'Incomplete or ambiguous inventory')
    }
    return data.result
  }
}

function distribution(values) {
  const a = values.toSorted((x, y) => x - y)
  const q = p => a[Math.ceil(a.length * p) - 1]
  return { samples: a.length, p50: q(0.5), p95: q(0.95), max: q(1) }
}

function payload(batch, sentMs, width) {
  return Array.from({ length: width }, (_, i) => ({
    content: Buffer.from(JSON.stringify(event(batch * width + i, sentMs))).toString('base64'),
  }))
}

// One in-flight produce and one consumer per stream. Consumption starts as
// soon as the first produce completes. Only ACK fully verified leases.
async function measure(call, streams, trial, stopped, width) {
  const batches = rows / width
  const t0 = Date.now()
  const ms = { produce: [], consume: [], ack: [], sentToRead: [], serverReceiptToRead: [] }
  let stoppedBy, lastProduce, lastRead, lastAck
  const guard = () => check(!stoppedBy && !stopped() && Date.now() - t0 < 120000, 'Stopped')
  const jobs = []
  for (const [lane, { origin, subscription }] of streams.entries()) {
    const expected = [], worker_id = 'verify'
    let read = 0, done = false
    const produce = async () => {
      for (let b = lane; b < batches; b += streams.length) {
        guard()
        const sentMs = Date.now()
        const records = payload(b, sentMs, width)
        const start = Date.now()
        await call('produce', origin + '/produce', 'POST', { records })
        lastProduce = Date.now()
        ms.produce.push(lastProduce - start)
        for (const { content } of records) expected.push({ content, sentMs })
        trial.accepted += records.length
      }
      done = true
    }
    const consume = async () => {
      let polls = 0
      while (!done || read < expected.length) {
        guard()
        if (read === expected.length) { await wait(5); continue }
        const max_records = Math.min(width, expected.length - read)
        const start = Date.now()
        const { batch_id, records } = await call('consume', subscription + '/consume', 'POST', { worker_id, max_records })
        const received = Date.now()
        check(records.length <= max_records, 'Invalid batch')
        if (!records.length) {
          check(++polls <= 12, 'Empty polls exceeded')
          await wait(Math.min(polls * 100, 1000))
          continue
        }
        check(validId(batch_id), 'Invalid lease')
        lastRead = received
        ms.consume.push(received - start)
        for (const r of records) {
          const want = expected[read++]
          check(r.content === want.content && Number.isSafeInteger(r.timestamp_ms), 'Payload, timestamp or order mismatch')
          ms.sentToRead.push(received - want.sentMs)
          ms.serverReceiptToRead.push(received - r.timestamp_ms)
        }
        trial.verified += records.length
        const ack = Date.now()
        await call('ack', subscription + '/batches/' + batch_id + '/ack', 'POST', { worker_id })
        lastAck = Date.now()
        ms.ack.push(lastAck - ack)
        trial.acked += records.length
      }
      const tail = await call('tail', subscription + '/consume', 'POST', { worker_id, max_records: 1 })
      check(tail.records.length === 0 && tail.batch_id === null, 'Unexpected tail')
    }
    for (const job of [produce, consume]) jobs.push(job().catch(err => { stoppedBy ??= err }))
  }
  await Promise.all(jobs)
  if (stoppedBy) throw stoppedBy
  check(trial.verified === rows && trial.acked === rows && trial.accepted === rows, 'Wrong totals')
  Object.assign(trial, {
    produceMs: lastProduce - t0, verifiedReadMs: lastRead - t0, ackMs: lastAck - t0,
    producedPerSec: Math.round(rows * 1000 / (lastProduce - t0)),
    ackedPerSec: Math.round(rows * 1000 / (lastAck - t0)),
    latencyMs: Object.fromEntries(Object.entries(ms).map(([key, values]) => [key, distribution(values)])),
  })
}

export function buildBinding(width) {
  return buildWorker(import.meta.dirname, 'k2-binding.mjs', { define: { K2_BATCH_WIDTH: String(width) } })
}

async function measureBinding({ account, token, streams, trial, stopped, shardedOnly, width }) {
  const batches = rows / width
  const { withWorker } = await import('./pipeline-worker.mjs')
  const script = await buildBinding(width)
  const bindings = streams.map((s, i) => ({ name: 'STREAM' + i, type: 'k2', stream: s.id }))
  trial.sends = []
  await withWorker({ account, token, bindings, script, cleanup: trial.cleanup }, async invoke => {
    // Let a new workers.dev endpoint propagate before timing the sends.
    await wait(45000)
    for (const route of shardedOnly ? ['/4/4'] : ['/1/1', '/1/4', '/4/4']) {
      check(!stopped(), 'Stopped')
      const result = await invoke(route)
      trial.sends.push(result)
      trial.accepted += result.accepted
      check(!result.failure && result.accepted === rows && result.sendMs.samples === batches, 'Incomplete binding send')
    }
  })
}

export async function compare({ account, token, checkProduce = false, binding = false, shardedOnly = false, width = 100 }, send = fetch, stopped = () => false) {
  check(width === 100 || width === 500, 'Expected a tested batch width')
  const root = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/k2/streams'
  const receipt = { started: new Date().toISOString(), checkProduce, binding, shardedOnly, rows: checkProduce ? width : rows, width, rowBytes: 700,
    http: {}, failures: [], runs: [], ok: false }
  const call = client(token, receipt, send)
  const list = () => call('list', root)
  try {
    const config = binding ? { retention_seconds: 3600, http: { enabled: false }, worker_binding: { enabled: true } } : settings
    for (const count of binding ? [4] : checkProduce ? [1] : [1, 4]) {
      const initial = await list()
      check(initial.length + count <= 20, 'Insufficient stream capacity')
      const trial = { streams: count, accepted: 0, verified: 0, acked: 0, cleanup: { absent: false, created: 0, deleted: 0 } }
      receipt.runs.push(trial)
      const streams = [], { cleanup } = trial
      const before = new Set(initial.map(s => s.id))
      try {
        for (let i = 0; i < count; i++) {
          const name = 'pq_cdc_' + randomBytes(12).toString('hex')
          check(!stopped() && !initial.some(s => s.name.toLowerCase() === name), 'Stopped or name collision')
          const created = await call('create', root, 'POST', { name, ...config }).catch(err => {
            // Only a lost response allows reconciliation by the random name.
            if (!err.definite) streams.push({ name })
            throw err
          })
          check(created?.name === name && validId(created.id) && !before.has(created.id) &&
            !streams.some(s => s.id === created.id), 'Unrecognized stream')
          const handle = { name, id: created.id }
          streams.push(handle)
          cleanup.created++
          if (binding) {
            check(created.http?.enabled === false && created.worker_binding?.enabled === true, 'Expected private binding only')
            continue
          }
          handle.origin = endpoint(created.id)
          check(created.endpoint === handle.origin && created.http?.enabled === true &&
            created.http.authentication === true && created.worker_binding?.enabled === false, 'Unexpected stream settings')
          if (checkProduce) {
            await call('produce', handle.origin + '/produce', 'POST', { records: payload(0, Date.now(), width) })
            trial.accepted = width
            continue
          }
          const sub = await call('subscribe', handle.origin + '/subscriptions', 'POST',
            { name: 'verify', start_at: { type: 'earliest' } })
          check(validId(sub.id), 'Bad subscription')
          handle.subscription = handle.origin + '/subscriptions/' + sub.id
        }
        if (binding) await measureBinding({ account, token, streams, trial, stopped, shardedOnly, width })
        else if (!checkProduce) await measure(call, streams, trial, stopped, width)
      } finally {
        async function owned(s) {
          const current = (await list()).find(x => x.name === s.name)
          if (!current || before.has(current.id)) return false
          if (!s.id && !streams.some(other => other.id === current.id)) {
            s.id = current.id
            cleanup.created++
          }
          return s.id === current.id
        }
        for (const s of streams) {
          let subscription = s.subscription
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              if (!await owned(s)) {
                if (s.id) break
                await wait(500)
                continue
              }
              if (subscription) {
                await call('unsubscribe', subscription, 'DELETE').catch(() => { cleanup.subscriptionError = true })
                subscription = undefined
                if (!await owned(s)) break
              }
              await call('delete', root + '/' + s.id, 'DELETE')
              cleanup.deleted++
              break
            } catch { await wait(500 * (attempt + 1)) }
          }
        }
        const after = await list()
        cleanup.absent = streams.every(s => !after.some(x => x.name === s.name || x.id === s.id))
        check(cleanup.absent && !cleanup.subscriptionError && cleanup.created === cleanup.deleted, 'Cleanup incomplete')
      }
    }
    receipt.ok = true
  } catch (err) {
    receipt.failed = err instanceof Invalid || /^Worker (?:PUT|POST|GET|DELETE|invocation) HTTP \d+(?: code \d+)?$/.test(err.message)
      ? err.message : 'Request failed'
  }
  receipt.finished = new Date().toISOString()
  return receipt
}

if (import.meta.main) {
  const width = process.argv.at(-1) === '--bulk' ? 500 : 100
  if (width === 500) process.argv.pop()
  const checkProduce = process.argv[3] === '--check-produce'
  const shardedOnly = process.argv[3] === '--binding-sharded'
  const binding = shardedOnly || process.argv[3] === '--binding'
  check(process.argv.length === (checkProduce || binding ? 4 : 3) && process.argv[2] === '--semantics', 'Expected --semantics [--check-produce|--binding|--binding-sharded] [--bulk]')
  let stopped = false
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopped = true })
  const auth = await session()
  if (!binding && process.env.SEMANTICS_K2_TOKEN) auth.token = process.env.SEMANTICS_K2_TOKEN
  const result = await compare({ ...auth, checkProduce, binding, shardedOnly, width }, fetch, () => stopped)
  const file = 'k2-' + Date.now() + '.json'
  await writeFile(new URL(file, import.meta.url), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
  console.log(file, JSON.stringify(result))
  if (!result.ok) process.exitCode = 1
}
