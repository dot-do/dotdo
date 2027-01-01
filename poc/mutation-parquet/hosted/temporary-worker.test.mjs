import assert from 'node:assert/strict'
import test from 'node:test'
import { digest } from '../shared.mjs'
import { removeSavedWorker, temporaryWorker } from './temporary-worker.mjs'

const auth = { account: 'mock', token: 'test', name: 'fixture' }
const namespace = 'a'.repeat(32)
const upload = { script: 'export default {}', expires: Date.now() + 60000, bindings: [] }

async function trial(fault) {
  let bindings, form
  const calls = []
  async function send(url, { method, redirect, body }) {
    calls.push(method)
    assert.equal(redirect, 'error')
    const ok = result => Response.json({ success: true, result })
    if (method === 'GET' && url.endsWith('/subdomain')) return ok({ subdomain: 'test' })
    if (method === 'GET' && url.endsWith('/settings')) {
      return bindings ? ok({ bindings }) : Response.json({ errors: [{ code: 10007 }] }, { status: 404 })
    }
    if (method === 'GET' && url.includes('/durable_objects/namespaces')) {
      const result = bindings ? [{ script: auth.name, id: namespace, use_sqlite: true }] : []
      return Response.json({ success: true, result, result_info: { per_page: 1000, total_count: result.length } })
    }
    if (method === 'PUT') {
      form = body
      bindings = JSON.parse(form.get('metadata')).bindings
      if (fault === 'lost upload') throw Error('Lost upload response')
      if (fault === 'rejected') return Response.json({ success: false })
      return ok({})
    }
    if (method === 'POST' && url.endsWith('/subdomain')) return ok({})
    assert.equal(method, 'DELETE')
    bindings = undefined
    if (fault === 'lost deletion') throw Error('Lost deletion response')
    return ok({})
  }
  const worker = await temporaryWorker(auth, send, async () => {})
  return { worker, send, uploaded: () => form, replace: value => { bindings = value },
    deletes: () => calls.filter(m => m === 'DELETE').length }
}

test('uploads bind the cleanup marker and expiry once and migrate only the trial SQLite classes', async () => {
  const { worker, uploaded } = await trial()
  for (const name of ['AUTH_HASH', 'EXPIRES']) {
    await assert.rejects(worker.deploy({ ...upload, bindings: [{ name }] }), /Reserved/)
  }
  await assert.rejects(worker.deploy({ ...upload, expires: 0 }), /Invalid trial/)
  assert.equal(uploaded(), undefined)
  const bindings = [{ name: 'PROBES', type: 'durable_object_namespace', class_name: 'Probe' }]
  await worker.deploy({ ...upload, bindings, modules: { 'trial.mjs': 'export class Probe {}' } })
  const form = uploaded()
  const meta = JSON.parse(form.get('metadata'))
  assert.deepEqual(meta.migrations.steps, [{ new_sqlite_classes: ['Probe'] }])
  assert.deepEqual(meta.bindings, [...bindings,
    { name: 'AUTH_HASH', type: 'plain_text', text: await digest(worker.bearer) },
    { name: 'EXPIRES', type: 'json', json: upload.expires }])
  assert.equal(await form.get(meta.main_module).text(), upload.script)
  assert.equal(await form.get('trial.mjs').text(), 'export class Probe {}')
})

test('saved Worker cleanup requires both the original marker and the SQLite namespace', async () => {
  const { worker, send, deletes } = await trial('lost deletion')
  await worker.deploy(upload)
  const finish = changes => removeSavedWorker(auth,
    { name: auth.name, bearer: worker.bearer, namespace, ...changes }, send, async () => {})
  await assert.rejects(finish({ namespace: 'b'.repeat(32) }), /Unrecognized SQLite namespace/)
  await assert.rejects(finish({ bearer: 'Bearer ' + 'c'.repeat(64) }), /Unrecognized temporary Worker/)
  assert.equal(deletes(), 0)
  assert.deepEqual(await finish(), { workerAbsent: true, classesAbsent: true })
  assert.deepEqual(await finish(), { workerAbsent: true, classesAbsent: true })
  assert.equal(deletes(), 1)
})

test('a rejected upload gives the trial no deletion rights', async () => {
  const { worker, deletes } = await trial('rejected')
  await assert.rejects(worker.deploy(upload), /Worker PUT/)
  await worker.remove({})
  assert.equal(deletes(), 0)
})

test('a lost response still permits cleanup of the exact trial Worker', async () => {
  for (const fault of ['lost upload', 'lost deletion']) {
    const { worker, deletes } = await trial(fault)
    const deploy = worker.deploy(upload)
    if (fault === 'lost upload') await assert.rejects(deploy, /Lost upload/)
    else await deploy
    const cleanup = {}
    await worker.remove(cleanup)
    assert.equal(deletes(), 1)
    assert.equal(cleanup.workerAbsent, true)
  }
})

test('cleanup rejects missing, conflicting and replaced Worker markers', async () => {
  const { worker, uploaded, replace, deletes } = await trial()
  await worker.deploy(upload)
  const { bindings: [marker], migrations } = JSON.parse(uploaded().get('metadata'))
  assert.equal(migrations, undefined)
  const changed = { ...marker, text: 'another trial' }
  for (const bindings of [[], [changed], [marker, changed]]) {
    replace(bindings)
    await assert.rejects(worker.remove({}), /Unrecognized temporary Worker/)
  }
  assert.equal(deletes(), 0)
})
