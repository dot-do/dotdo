import assert from 'node:assert/strict'
import test from 'node:test'
import { temporaryWorker } from './temporary-worker.mjs'

async function trial(fault) {
  let bindings
  const calls = []
  async function send(url, { method, redirect }) {
    calls.push(method)
    assert.equal(redirect, 'error')
    const ok = result => Response.json({ success: true, result })
    if (method === 'GET' && url.endsWith('/subdomain')) return ok({ subdomain: 'test' })
    if (method === 'GET' && url.endsWith('/settings')) {
      return bindings ? ok({ bindings }) : Response.json({ errors: [{ code: 10007 }] }, { status: 404 })
    }
    if (method === 'PUT') {
      bindings = [worker.marker]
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
  const worker = await temporaryWorker({ account: 'mock', token: 'test', name: 'fixture' }, send, async () => {})
  return { worker, replace: value => { bindings = value }, deletes: () => calls.filter(m => m === 'DELETE').length }
}

test('a rejected upload gives the trial no deletion rights', async () => {
  const { worker, deletes } = await trial('rejected')
  await assert.rejects(worker.deploy(new FormData()), /Worker PUT/)
  await worker.remove({})
  assert.equal(deletes(), 0)
})

test('a lost response still permits cleanup of the exact trial Worker', async () => {
  for (const fault of ['lost upload', 'lost deletion']) {
    const { worker, deletes } = await trial(fault)
    const deploy = worker.deploy(new FormData())
    if (fault === 'lost upload') await assert.rejects(deploy, /Lost upload/)
    else await deploy
    const cleanup = {}
    await worker.remove(cleanup)
    assert.equal(deletes(), 1)
    assert.equal(cleanup.workerAbsent, true)
  }
})

test('cleanup rejects missing, conflicting and replaced Worker markers', async () => {
  const { worker, replace, deletes } = await trial()
  await worker.deploy(new FormData())
  const changed = { ...worker.marker, text: 'another trial' }
  for (const bindings of [[], [changed], [worker.marker, changed]]) {
    replace(bindings)
    await assert.rejects(worker.remove({}), /Unrecognized temporary Worker/)
  }
  assert.equal(deletes(), 0)
})
