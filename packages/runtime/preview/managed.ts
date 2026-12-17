import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {isDeepStrictEqual} from 'node:util'
import type {Head} from 'digital-objects/durable-contract'
import {identity,type Space} from '../src/definition.ts'
import type {Pin} from '../src/projection/model.ts'
import type {connect} from '../src/client.ts'
import type {Model} from '../test/oracle/history.ts'
import type {openFileAudit} from '../test/oracle/archive.ts'

type Raw=ReturnType<ReturnType<typeof openFileAudit>['finish']>
type Client=ReturnType<typeof connect>

// A journal pin can precede the managed file. Only an explicitly incomplete
// raw audit may wait. Bad bytes, a changed vector or a reappearing quarantined
// object reject the rehearsal. Never request more repair during this check.
export async function confirmManaged(
  truth:Pick<Model,'heads'>, live:Space, read:()=>Promise<Raw>,
  client:Pick<Client,'sync'|'owner'>, absent?:string,
  pause:()=>Promise<void>=()=>delay(5000),
  observed?:{pin:Pin,digest?:string}
) {
  const scope=identity(live)
  const expected=truth.heads.filter(h=>isDeepStrictEqual(identity(h),scope))
  assert.deepEqual(expected.map(h=>h.owner).sort(),[...live.owners].sort())
  const unique=truth.heads.reduce((n,h)=>n+Number(h.seq),0)
  const start=performance.now()
  for(let polls=1;polls<=18;polls++) {
    const proof=await read()
    assert(!absent || proof.files.every(f=>f.key!==absent),'original roll reappeared')
    if(!proof.complete) {
      assert(proof.missing.length===1 && proof.unique===unique-1,'unexpected sink gaps')
      const gap=proof.missing[0]
      assert.deepEqual(expected.find(h=>h.owner===gap.head.owner),gap.head)
      assert(gap.from===gap.head.seq && gap.to===gap.head.seq && (!observed || observed.digest===gap.head.digest),
        'unexpected missing position')
      if(polls<18)await pause()
      continue
    }
    assert(proof.unique===unique && !proof.missing.length && proof.files.length,'missing sink proof')
    const pin=await client.sync(live,{repair:false})
    if(observed)assert.deepEqual(pin,observed.pin,'visible and audited pins differ')
    assert.deepEqual(pin.scope,scope)
    assert.equal(pin.heads.length,expected.length)
    const owners=[]
    for(const head of expected) {
      assert.deepEqual(pin.heads.find((h:Head)=>h.owner===head.owner),head)
      const status=await client.owner(live,head.owner).status()
      for(const h of [status.committed,status.delivered,status.audited,status.published])
        assert.deepEqual(h,head,'unconfirmed managed owner')
      assert.equal(status.pending,0,'owner backlog')
      owners.push(status)
    }
    return {pin,owners,proof,polls,elapsedMs:performance.now()-start,...(absent && {absent})}
  }
  throw Error('pilot managed sink deadline')
}
