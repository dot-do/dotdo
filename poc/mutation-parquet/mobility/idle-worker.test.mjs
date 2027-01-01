import {test} from 'node:test'
import assert from 'node:assert/strict'
import { buildWorker } from '../build.mjs'
import { localWorker } from '../miniflare.mjs'
import { digest } from '../shared.mjs'

const script = await buildWorker(import.meta.dirname, 'idle-simulation.mjs')
const day=86400000, hour=3600000
for (const moves of [false,true]) {
  test('isolated timers, no reads during idle, week move = '+moves,async t=>{
    const mf = localWorker({
      name: 'idle', script,
      durableObjects: { PROBES: { className: 'Probe', useSQLite: true } },
      bindings: { MOVES: moves, EXPIRES: Date.now()+100000, START_BY: Date.now()+100000, AUTH_HASH: await digest('test') },
    })
    t.after(()=>mf.dispose())
    const pool = await mf.getDurableObjectNamespace('PROBES')
    const controller = pool.get(pool.idFromName('test-control'))
    const advance = async () => (await controller.fetch('https://controller.test/')).json()
    const call=async path=>{
      const r=await mf.dispatchFetch('http://local.test/'+path,{method:'POST',headers:{authorization:'test'}})
      assert.equal(r.status,200)
      return r.json()
    }
    assert.equal((await mf.dispatchFetch('http://local.test/start',{method:'POST'})).status,403)
    const initial=await call('start')
    assert.equal(initial.alarm,initial.state.zero+hour)
    assert.equal(Object.keys(initial.state.seed).length,40)
    assert.deepEqual(await call('status'),initial)
    assert.deepEqual(await call('start'),initial)
    const read=async(group)=>{
      for(const name of Object.keys(initial.state.seed).filter(k=>k.startsWith(group+'-')))
        await mf.unsafeEvictDurableObject('idle','Probe',{name})
      return advance()
    }
    const one=await read('hour')
    assert.equal(one.alarm,initial.state.zero+day)
    const two=await read('day')
    assert.equal(two.alarm,initial.state.zero+7*day)
    const week=await read('week')
    assert.equal(week.state.extend,!moves)
    let end=week
    if (!moves) {
      const reset=await advance()
      assert.equal(reset.state.next,'afterWeek')
      assert.equal(reset.state.due,reset.state.recleared+35*day)
      assert.equal(Object.keys(reset.state.clears.week).length,6)
      assert(reset.alarm<=reset.state.due)
      const after=await read('week')
      assert.equal(after.state.next,'untouched')
      end=await read('untouched')
    }
    assert.equal(end.state.phase,'complete')
    assert.equal(end.alarm,null)
    for(const round of Object.values(end.state.rounds))for(const [name,row] of Object.entries(round.rows)){
      assert(row.valid,name)
      if(name.includes('wipe'))assert.equal(row.before,null)
    }
    assert.deepEqual(await call('status'),end)
  })
}
