import assert from 'node:assert/strict'
import {test} from 'node:test'
import {verifyAbortOffers} from './aborted.ts'

function fixture() {
  const events:Record<string,unknown>[]=[]
  const stamps=new Set<string>()
  function at(value:number) { stamps.add(value+'/'+value);return value }
  for(let i=0;i<=2;i++) {
    const due=1000+i*1000
    const arrival={idx:i,due,submitted:due+1,sent:at(due+2),sentUTC:due+2}
    events.push(i===2 ? {...arrival,attempts:1,received:null,receivedUTC:null,seq:null,
      error:'fetch failed',dispatch:null,receipt:null} :
      {...arrival,attempts:i?1:2,received:at(due+20),receivedUTC:due+20,dispatch:due+3,
        seq:i+1,error:null,receipt:'{}',queryMs:at(4000),queryUTC:4000,seen:at(4500),seenUTC:4500})
  }
  const failure={at:3099,message:'fetch failed',stage:'mutation'}
  return {events,stamps,failure,check:()=>verifyAbortOffers(events,stamps,2,1000,3000,failure)}
}

test('aborted schedule counts two receipts and an intentional retry before one unanswered offer',()=>{
  assert.equal(fixture().check(),3)
})

test('never trim extra offers or attribute a response or journal row to the unanswered mutation',()=>{
  const extra=fixture()
  extra.events.push({...extra.events[2],idx:3})
  assert.throws(extra.check,/extra_offer/)
  for(const change of [{received:3100},{receivedUTC:3100},{receipt:'{}'},{attempts:2},
    {seq:3},{dispatch:3003},{error:null},{error:'different failure'}]) {
    const f=fixture()
    Object.assign(f.events[2],change)
    assert.throws(f.check,/unexplained_offer/)
  }
  const premature=fixture()
  premature.failure.at=2800
  assert.throws(premature.check,/unexplained_offer/)
})

test('every prefix offer needs its own retry count, dispatch, sequence and clock evidence',()=>{
  for(const change of [{idx:1},{attempts:1},{seq:2},{receipt:null},{dispatch:null},
    {received:null},{error:'fetch failed'},{seenUTC:9000}]) {
    const f=fixture()
    Object.assign(f.events[0],change)
    assert.throws(f.check)
  }
  for(const time of [1002,1020,2002,2020,3002,4000,4500]) {
    const f=fixture()
    f.stamps.delete(time+'/'+time)
    assert.throws(f.check)
  }
})
