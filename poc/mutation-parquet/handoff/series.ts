// Regenerate sparse millisecond counts from the sealed six hours. The release
// audit re-ranks these counts offline without access to the original payloads.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,lstatSync,readdirSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'

assert(process.argv.length<=3)
const root=process.argv[2]??tmpdir()
const evidence=join(import.meta.dirname,'evidence')
const hash=(file:string)=>createHash('sha256').update(readFileSync(file)).digest('hex')
const dirs=readdirSync(root,{withFileTypes:true}).filter(e=>e.isDirectory()).map(e=>e.name)
const series=[]
for(const label of ['w10','w11','w12','w13','w14','w15']) {
  const record=join(evidence,'window-'+label+'.json')
  const {id,independent:a}=JSON.parse(readFileSync(record,'utf8'))
  assert(a.pass && a.exact && a.verified===7200 && a.offeredRate===2 && a.seconds===3600)
  const names=dirs.filter(d=>d.startsWith('dotdo-window-'+id+'-'))
  assert.equal(names.length,1,label)
  const file=join(root,names[0],'evidence.sqlite')
  function seal() {
    const info=lstatSync(file)
    assert(info.isFile() && info.size===a.evidenceBytes && info.size<=1<<30)
    assert(!['-shm','-wal','-journal'].some(ext=>existsSync(file+ext)))
    assert.equal(hash(file),a.evidenceSha256)
    assert.equal(hash(join(root,names[0],'result.json')),a.resultSha256)
  }
  seal()
  const db=new DatabaseSync(pathToFileURL(file).href+'?immutable=1&mode=ro',{readOnly:true})
  const blocks=Array.from({length:6},()=>new Map<number,number>())
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    const sql='SELECT idx, queryUTC-commitMs AS ms FROM journal WHERE raw IS NOT NULL ORDER BY idx'
    let next=0
    for(const {idx,ms} of db.prepare(sql).iterate()) {
      assert(idx===next++ && typeof ms==='number' && Number.isSafeInteger(ms) && ms>0)
      const counts=blocks[Math.floor(Number(idx)/1200)]
      counts.set(ms,1+(counts.get(ms)??0))
    }
    assert.equal(next,7200)
  } finally {db.close()}
  seal()
  series.push({label,windowSha256:hash(record),blocks:blocks.map(b=>[...b].sort(([a],[c])=>a-c))})
}
const name=join(evidence,'query-series.json')
const output=JSON.stringify({unit:'ms',sample:'queryUTC-commitMs',offersPerBlock:1200,series})+'\n'
if(existsSync(name))assert(readFileSync(name,'utf8')===output,'series changed')
else writeFileSync(name,output,{flag:'wx'})
console.log(hash(name))
