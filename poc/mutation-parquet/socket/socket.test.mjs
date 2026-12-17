import test from 'node:test'
import assert from 'node:assert/strict'
import { start, trial } from './run.mjs'

test('two SQLite DOs exchange identical bytes through stub RPC and upgraded sockets', async t => {
  const app = await start()
  t.after(() => app.dispose())
  for (const [width, count, pause] of [[1, 3, 5], [100, 50, 0], [500, 10, 0]]) {
    const rpc = await trial(app, 'rpc', width, count, pause)
    const socket = await trial(app, 'socket', width, count, pause)
    assert.equal(socket.bytes, rpc.bytes)
    assert.equal(socket.upgrades, 1)
    assert.equal(socket.rows, width * count)
  }
})

for (const mode of ['rpc', 'socket']) test(mode + ' guards gaps and conflicts, then deduplicates after reconnect', async t => {
  const app = await start()
  t.after(() => app.dispose())
  const args = { name: 'retry-' + mode, mode, first: 1, count: 1, width: 1 }
  assert.equal((await app.call('relay', args)).replays, 0)
  await app.call('close', args)
  const again = await app.call('relay', args)
  assert.equal(again.upgrades, mode === 'socket' ? 1 : 0)
  assert.equal(again.replays, 1)
  await assert.rejects(app.call('relay', { ...args, first: 3 }), /gap|missing receipt/)
  await assert.rejects(app.call('relay', { ...args, width: 100 }), /conflict|missing receipt/)
  await app.call('relay', { ...args, first: 2 })
  assert.equal((await app.call('verify', { ...args, count: 2 })).rows, 2)
  await app.call('close', args)
})
