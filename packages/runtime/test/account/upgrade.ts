// Live traffic across a deployment change. Run it, deploy or roll back while it runs, and it
// reports whether every acknowledged charge is there once. Accounts stay behind for the next run.
//   node test/account/upgrade.ts <url> <keys.json> <name> <seconds>
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {connect} from '../../src/account/restore.ts'
import {account, used} from './start.ts'

const [url,path,name,seconds='30']=process.argv.slice(2)
const {keys}=JSON.parse(await readFile(path,'utf8'))
const at={tenant:'check-a',env:'test',ns:'upgrade.example',account:name}
const me=account(connect(url,keys['check-a'],12),at)
const before=await me.read()
const fresh=!before.meters?.length
if (fresh) {
  for (const answer of [await me.grant(),await me.meter('spend','1000000')]) assert.equal(answer.ok,true)
  await me.reserve('kept','a','2')
  await me.commit('kept','a','2')
  await me.reserve('open','a','3',{ttlMs:3_600_000})
}
const start=fresh ? 2n : BigInt(used(before)[0])
const first=await me.reserve('kept','z')
assert.equal(first.state,'committed')
const run=crypto.randomUUID().slice(0,8), until=Date.now()+Number(seconds)*1000
let charged=0n, slowest=0, replays=0
await Promise.all([0,1,2,3].map(async lane=>{
  for (let i=0;Date.now()<until;i++) {
    const id=`${run}-${lane}-${i}`, began=Date.now()
    const held=await me.reserve(id,'a')
    assert.equal(held.ok,true,JSON.stringify(held))
    const done=await me.commit(id,'a')
    assert.equal(done.ok,true,JSON.stringify(done))
    if (held.replayed || done.replayed) replays++
    charged++
    slowest=Math.max(slowest,Date.now()-began)
  }
}))
const after=await me.read()
assert.deepEqual(used(after),[String(start+charged),'3'])
assert.deepEqual((await me.reserve('kept','z')).commit,first.commit)
console.log(JSON.stringify({name,fresh,charged:String(charged),replays,slowestPairMs:slowest,used:used(after),storedBytes:after.storedBytes ?? 'old build',receipt:first.commit.digest.slice(0,12)}))
