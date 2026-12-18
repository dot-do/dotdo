// Offline diagnostic for settled single-owner preview windows. No release
// credit is awarded here, even if the entire retained prefix is intact.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createReadStream,existsSync,lstatSync,readFileSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {crc32,inflateRawSync} from 'node:zlib'
import {canonical,validateHead,verifyVersion,ZERO,type Command,type Receipt,type Version} from 'digital-objects/durable-contract'

const hash=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex')
async function fileHash(path:string) {
  const hasher=createHash('sha256')
  for await(const data of createReadStream(path)) hasher.update(data)
  return hasher.digest('hex')
}

// RFC 1952 members may be concatenated at arbitrary byte boundaries. Walk
// the actual raw DEFLATE lengths, including optional header fields. Searching
// for the magic bytes inside compressed data could find false boundaries.
export function splitGzip(data:Buffer) {
  const limit=16<<20
  assert(data.length && data.length<=(8<<20))
  const parts:Buffer[]=[]
  const members:{offset:number,bytes:number,decoded:number,crc32:string,records:number}[]=[]
  let at=0,total=0
  while(at<data.length) {
    assert(members.length<4096 && data.readUInt16BE(at)===0x1f8b && data[at+2]===8)
    const offset=at,flags=data[at+3]
    assert(!(flags&0xe0))
    at+=10
    if(flags&4) at+=2+data.readUInt16LE(at)
    for(const flag of [8,16]) if(flags&flag) {
      const end=data.indexOf(0,at)
      assert(end>=at)
      at=end+1
    }
    if(flags&2) {
      assert.equal(data.readUInt16LE(at),crc32(data.subarray(offset,at))&0xffff)
      at+=2
    }
    // The synchronous info overload is missing from @types/node 22.
    const {buffer,engine}=inflateRawSync(data.subarray(at),{info:true,maxOutputLength:Math.max(1,limit-total)}) as
      unknown as {buffer:Buffer,engine:{bytesWritten:number}}
    assert(engine.bytesWritten>0)
    at+=engine.bytesWritten
    const crc=data.readUInt32LE(at)
    assert.equal(crc32(buffer),crc)
    assert.equal(buffer.length,data.readUInt32LE(at+4))
    at+=8
    total+=buffer.length
    assert(total<=limit)
    parts.push(buffer)
    members.push({offset,bytes:at-offset,decoded:buffer.length,crc32:crc.toString(16).padStart(8,'0'),records:0})
  }
  return {members,body:Buffer.concat(parts,total)}
}

const scope={tenant:'synthetic',env:'preview',ns:'window.bench.example',branch:'main',variant:'control'}
const owner='writer-0'
const hot='https://schema.org.ai/Dataset',repo='https://github.com/vercel/next.js'

// Reconstruct submitted actions even for receipts that have no retained
// body. Their server-side timestamps and version hashes cannot be regenerated.
function command(idx:number):Omit<Command,'session'> {
  const act='bench-'+String(idx).padStart(6,'0')
  const id='post-'+String(idx%4).padStart(6,'0')
  const phase=Math.floor(idx/4)%5
  const link={verb:'about',ref:hot,deleted:0 as const}
  const rels=[[link,{...link,ref:repo}],[],[{...link,deleted:1 as const}],[link]][phase]
  return {type:'Post',id,actor:'writer',act,key:act,step:0,event:phase===0?'create':phase===4?'delete':'update',
    ...(phase===4?{deleted:1}:{data:JSON.stringify({tier:idx%2?'1':1,revision:idx}),content:hash(act).repeat(6),rels})}
}

function intervals(ids:number[]) {
  const runs:number[][]=[]
  for(const n of [...ids].sort((a,b)=>a-b)) {
    const tail=runs.at(-1)
    if(tail && tail[1]===n-1) tail[1]=n
    else runs.push([n,n])
  }
  return runs
}

function reconcile(dir:string,db:DatabaseSync) {
  const receipts=new Map<number,{idx:number,receipt:Receipt}>()
  let obj:string|undefined
  for(const {idx,receipt:text} of db.prepare('SELECT idx,receipt FROM arrivals WHERE receipt IS NOT NULL').iterate()) {
    assert(typeof idx==='number' && Number.isSafeInteger(idx) && idx>=0 && idx<3600 && typeof text==='string')
    const r:Receipt=JSON.parse(text)
    validateHead(r)
    obj??=r.obj
    const n=Number(r.seq),cmd=command(idx)
    assert(n>0 && n<=3600 && !receipts.has(n))
    assert.deepEqual(r,{...scope,owner,obj,gen:1,epoch:1,seq:String(n),digest:r.digest,act:cmd.act,step:0,key:cmd.key,
      inputHash:hash(canonical(cmd)),result:{type:cmd.type,id:cmd.id}})
    receipts.set(n,{idx,receipt:r})
  }
  const source=[...receipts.keys()]
  assert(source.every(n=>n<=receipts.size))
  const inbox=join(dir,'inbox')
  assert(lstatSync(inbox).isDirectory())
  const names=new Set(readdirSync(inbox).map(n=>'inbox/'+n))
  assert(names.size<=125)
  const retained=new Map<number,{raw:string,seen:number,ts:number}>()
  const duplicates:number[]=[]
  let compressed=0,decoded=0,occurrences=0
  const files=[]
  for(const {key,bytes,hash:sha256,seen} of db.prepare('SELECT * FROM objects ORDER BY key').iterate()) {
    assert(typeof key==='string' && /^inbox\/[a-z0-9-]+\.json\.gz$/i.test(key) && names.delete(key))
    assert(typeof bytes==='number' && bytes>0 && bytes<=(8<<20) && typeof seen==='number')
    const path=join(dir,key),stat=lstatSync(path)
    compressed+=bytes
    assert(compressed<=(64<<20) && stat.isFile() && stat.size===bytes)
    const data=readFileSync(path)
    assert(hash(data)===sha256)
    const {body,members}=splitGzip(data)
    decoded+=body.length
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(body)
    const positions=new Set<number>()
    let member=0,boundary=members[0].decoded,end=0
    for(const line of text.replace(/\n$/,'').split('\n')) {
      end+=Buffer.byteLength(line)
      // Attribute records to the member containing the end of their line.
      while(end>boundary) boundary+=members[++member].decoded
      end++
      const data=JSON.parse(line)
      for(const envelope of Array.isArray(data)?data:[data]) {
        assert.deepEqual(Object.keys(envelope),['payload'])
        const raw=envelope.payload
        assert(typeof raw==='string')
        const row:Version=JSON.parse(raw)
        verifyVersion(row)
        const n=Number(row.seq),expected=receipts.get(n)
        assert(expected && canonical(row)===raw)
        const cmd=command(expected.idx)
        const rels=cmd.rels??[repo,hot].map(ref=>({verb:'about',ref,deleted:1}))
        assert(row.tenant===scope.tenant && row.env===scope.env && row.ns===scope.ns && row.branch===scope.branch &&
          row.variant===scope.variant && row.gen===1 && row.epoch===1 && row.obj===obj && row.owner===owner &&
          row.actor==='writer' && row.session==='window' && row.source==='digital-objects' && row.step===0 &&
          row.act===cmd.act && row.type===cmd.type && row.id===cmd.id && row.event===cmd.event &&
          row.deleted===(cmd.deleted??0) && row.content===(cmd.content??'') && row.data===(cmd.data??'') &&
          row.prev===(n===1?ZERO:receipts.get(n-1)?.receipt.digest) && row.digest===expected.receipt.digest)
        assert.deepEqual(row.rels,rels)
        const prior=retained.get(n)
        if(prior) {
          assert.equal(prior.raw,raw)
          duplicates.push(n)
        }
        retained.set(n,{raw,seen:Math.min(seen,prior?.seen??Infinity),ts:row.ts})
        positions.add(n)
        members[member].records++
        occurrences++
      }
    }
    assert(positions.size)
    files.push({sha256,bytes,decoded:body.length,positions:intervals([...positions]),members})
  }
  assert(!names.size)
  const observed=new Set<number>()
  let logged=0
  for(const row of db.prepare('SELECT * FROM journal').iterate()) {
    const n=Number(row.seq),match=receipts.get(n),file=retained.get(n)
    assert(match && row.owner===owner && row.digest===match.receipt.digest)
    if(row.raw!==null) {
      assert(file && file.raw===row.raw && file.seen===row.seen)
      logged++
    }
    if(row.idx!==null) {
      assert(row.idx===match.idx && typeof row.queryMs==='number' && (!file || file.ts===row.commitMs))
      observed.add(n)
    }
  }
  assert.equal(logged,retained.size)
  return {files,compressed,decoded,occurrences,duplicatePositions:duplicates,receipts:receipts.size,
    sinkPositions:retained.size,observedPositions:observed.size,
    sinkOnly:intervals(source.filter(n=>retained.has(n) && !observed.has(n))),
    missingFromSink:intervals(source.filter(n=>!retained.has(n))),
    missingFromQuery:intervals(source.filter(n=>!observed.has(n)))}
}

async function inspect(dir:string) {
  const file=join(dir,'evidence.sqlite'),report=join(dir,'result.json')
  const settled=()=>['-wal','-shm','-journal'].every(s=>!existsSync(file+s))
  assert(settled() && lstatSync(report).isFile() && lstatSync(report).size<=(4<<20))
  const json=readFileSync(report)
  const r=JSON.parse(json.toString('utf8'))
  const stat=lstatSync(file)
  assert(r.evidencePath==='evidence.sqlite' && r.fixed.format==='pipeline' && r.fixed.owners===1 && r.fixed.slots===4)
  assert(stat.isFile() && stat.size===r.evidenceBytes && stat.size<=(512<<20) && await fileHash(file)===r.sha256)
  const db=new DatabaseSync(pathToFileURL(file).href+'?immutable=1&mode=ro',{readOnly:true})
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY')
    assert.equal(db.prepare('PRAGMA quick_check').get()?.quick_check,'ok')
    const findings=reconcile(dir,db)
    assert(findings.receipts===r.accepted && findings.observedPositions===r.audited &&
      findings.duplicatePositions.length===r.meters.duplicates && findings.compressed<=r.meters.archiveBytes)
    assert(settled() && await fileHash(file)===r.sha256 && readFileSync(report).equals(json))
    return {diagnostic:true,credit:0,resultSha256:hash(json),evidenceSha256:r.sha256,evidenceBytes:stat.size,...findings}
  } finally {db.close()}
}

if(import.meta.main) {
  try {
    assert(process.argv.length===3)
    console.log(JSON.stringify(await inspect(process.argv[2])))
  } catch {
    // Never emit paths, archive keys, receipt contents or application errors.
    console.error('Cannot reconcile settled hosted gzip evidence')
    process.exitCode=1
  }
}
