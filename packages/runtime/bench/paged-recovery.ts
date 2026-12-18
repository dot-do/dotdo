// Offline, single-scope reconstruction. This code never publishes to an
// existing bucket or accepts a vector inferred from the sink being recovered.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {closeSync,existsSync,fstatSync,linkSync,lstatSync,mkdirSync,openSync,opendirSync,
  readSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs'
import {dirname,join,relative,resolve,sep} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setImmediate} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {Miniflare} from 'miniflare'
import {canonical,routeKey,scopeKey,validateHead,verifyVersion,ZERO,type Head,type Version} from 'digital-objects/durable-contract'
import {checkedSize,readFlags,sameFile} from '../src/archive-inventory.ts'
import {covered,head,identity,latest} from '../src/projection/audit.ts'
import {Files} from '../src/projection/files.ts'
import {Projection,type Bucket,type Pin} from '../src/projection/index.ts'

const maxFiles=65_536,maxRows=100_000,maxBytes=256<<20
const pageBytes=2<<20,pageRows=512,maxLinks=4096
const hex=/^[a-f0-9]{64}$/
const member=/^[a-f0-9]{64}\.ndjson$/
const hash=()=>createHash('sha256')
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
type Checkpoint={heads:Head[],inventorySHA256:string}
type Source={archive:string,checkpoint:string,sha256:string}|{evidence:string,sha256:string}
type Controls={signal?:AbortSignal,onPage?:(n:number)=>void}
type Entry={raw:string,bytes:number}
type Metrics=ReturnType<typeof counters>
const counters=()=>({files:0,inputBytes:0,versions:0,duplicates:0,positions:0,uniqueBytes:0,
  docs:0,edges:0,peakStateBytes:0,pages:0,maxPageRows:0,maxPageBytes:0,proofReads:0,proofBytes:0,
  publishedBytes:0,putAttempts:0,queryReads:0,queryBytes:0,peakNodeRss:0})

function roster(checkpoint:Checkpoint) {
  assert(hex.test(checkpoint.inventorySHA256) && Array.isArray(checkpoint.heads) &&
    checkpoint.heads.length>0 && checkpoint.heads.length<=100,'invalid checkpoint')
  const heads=checkpoint.heads.map(h=>{
    validateHead(h)
    assert.deepEqual(head(h),h,'unexpected head fields')
    assert(scopeKey(h)===scopeKey(checkpoint.heads[0]),'mixed scopes')
    return head(h)
  }).sort((a,b)=>a.owner<b.owner?-1:a.owner>b.owner?1:0)
  assert.equal(new Set(heads.map(h=>h.owner)).size,heads.length,'duplicate owner')
  const total=heads.reduce((n,h)=>n+BigInt(h.seq),0n)
  assert(total<=BigInt(maxRows),'position budget')
  return {heads,total:Number(total),scope:identity(heads[0])}
}
type Roster=ReturnType<typeof roster>

// A file name commits to its bytes, while a separately trusted sorted
// inventory commits to every file, including ones containing only retries.
function inventory(keys:string[]) {
  const h=hash()
  for(const key of keys.sort()) h.update(key+'\n')
  return h.digest('hex')
}

function directory(dir:string,expected:string) {
  assert(lstatSync(dir).isDirectory(),'expected archive directory')
  const entries=opendirSync(dir),keys:string[]=[]
  try {
    for(let item;(item=entries.readSync());) {
      assert(item.isFile() && member.test(item.name),'unexpected archive member')
      assert(keys.length<maxFiles,'file budget')
      keys.push(item.name)
    }
  } finally { entries.closeSync() }
  assert.equal(inventory(keys),expected,'changed inventory')
  return keys
}

// Do not trust readdir, a pathname, a UTF-8 replacement character, a
// claimed file length or the unkeyed hash inside a wire row.
function read(path:string,maximum:number,accept?:(b:Buffer)=>void) {
  const fd=openSync(path,readFlags)
  try {
    const before=fstatSync(fd,{bigint:true})
    assert(before.isFile() && before.size>0n && before.size<=BigInt(maximum),'file budget')
    const size=Number(before.size),chunk=Buffer.allocUnsafe(Math.min(size,64<<10)),h=hash()
    for(let offset=0;offset<size;) {
      const n=readSync(fd,chunk,0,Math.min(size-offset,chunk.length),offset)
      assert(n>0,'short read')
      const part=chunk.subarray(0,n)
      h.update(part)
      accept?.(part)
      offset+=n
    }
    assert(sameFile(before,fstatSync(fd,{bigint:true})) &&
      sameFile(before,lstatSync(path,{bigint:true})),'changed file')
    return {size,sha:h.digest('hex')}
  } finally {closeSync(fd)}
}

async function scan(dir:string,expected:string,signal?:AbortSignal,accept?:(raw:string,bytes:number)=>void) {
  const files=directory(dir,expected)
  const scratch=Buffer.allocUnsafe(pageBytes)
  let total=0
  for(const [i,key] of files.entries()) {
    signal?.throwIfAborted()
    const path=join(dir,key)
    const size=checkedSize(lstatSync(path,{bigint:true}))
    total+=size
    assert(total<=maxBytes,'archive budget')
    let length=0,rows=0
    const file=read(path,size,accept ? bytes=>{
      for(let from=0;from<bytes.length;) {
        const end=bytes.indexOf(10,from),to=end===-1?bytes.length:end
        assert(length+to-from<=pageBytes-2,'row budget')
        length+=bytes.copy(scratch,length,from,to)
        if(end===-1) break
        assert(length && ++rows<=32768,'invalid member rows')
        accept(utf8.decode(scratch.subarray(0,length)),length)
        length=0
        from=end+1
      }
    }:undefined)
    assert(file.sha+'.ndjson'===key && file.size===size,'member checksum')
    if(accept) assert(!length && rows>0,'incomplete member')
    if(i%64===0) await setImmediate()
  }
  directory(dir,expected)
  return {files:files.length,inputBytes:total}
}

function initialize(db:DatabaseSync) {
  db.exec(`
    PRAGMA trusted_schema=OFF;
    PRAGMA page_size=4096;
    PRAGMA max_page_count=262144;
    PRAGMA cache_size=-4096;
    PRAGMA temp_store=FILE;
    CREATE TABLE versions(writer INTEGER,seq INTEGER,raw TEXT NOT NULL,bytes INTEGER NOT NULL,
      PRIMARY KEY(writer,seq)) WITHOUT ROWID;
    CREATE TABLE current(k TEXT PRIMARY KEY,writer INTEGER NOT NULL,value TEXT NOT NULL,
      bytes INTEGER NOT NULL) WITHOUT ROWID;
    BEGIN IMMEDIATE;
  `)
}

function writer(db:DatabaseSync,r:Roster,m:Metrics) {
  const owners=new Map(r.heads.map((h,i)=>[h.owner,i]))
  const insert=db.prepare('INSERT INTO versions VALUES(?,?,?,?) ON CONFLICT DO NOTHING')
  const find=db.prepare('SELECT raw FROM versions WHERE writer=? AND seq=?')
  return (raw:string,bytes:number)=>{
    assert(++m.versions<=4*maxRows,'delivery budget')
    const v:Version=JSON.parse(raw)
    verifyVersion(v)
    assert(v.source==='digital-objects' && v.rels.length<=maxLinks && canonical(v)===raw,'invalid local row')
    const i=owners.get(v.owner)
    assert(i!==undefined && routeKey(v)===routeKey(r.heads[i]),'unexpected route')
    assert(BigInt(v.seq)<=BigInt(r.heads[i].seq),'unexpected tail')
    if(!insert.run(i,Number(v.seq),raw,bytes).changes) {
      assert(find.get(i,Number(v.seq))?.raw===raw,'conflicting replay')
      m.duplicates++
    } else {
      m.positions++
      m.uniqueBytes+=bytes+1
    }
  }
}

// Finish all source-chain checks before creating R2. Derive an independent
// last-write-wins view in SQLite, including both kinds of tombstone.
function authenticate(db:DatabaseSync,r:Roster,m:Metrics) {
  const prev=db.prepare('SELECT writer,bytes FROM current WHERE k=?')
  const save=db.prepare('INSERT OR REPLACE INTO current VALUES(?,?,?,?)')
  let state=0
  function update(i:number,key:string[],value:object) {
    const k=JSON.stringify(key),old=prev.get(k)
    if(old) {
      assert(old.writer===i,'conflicting record owner')
      state-=Number(old.bytes)
    } else if(key.length===2) m.docs++
    else m.edges++
    const raw=canonical(value),bytes=Buffer.byteLength(raw)
    state+=bytes
    m.peakStateBytes=Math.max(m.peakStateBytes,state)
    assert(state<=8<<20 && m.docs+m.edges<=32768,'materialized state budget')
    save.run(k,i,raw,bytes)
  }
  const rows=db.prepare('SELECT raw FROM versions WHERE writer=? ORDER BY seq')
  for(const [i,end] of r.heads.entries()) {
    let seq=0,digest=ZERO
    for(const {raw} of rows.iterate(i)) {
      const v:Version=JSON.parse(String(raw))
      assert(v.seq===String(++seq) && v.prev===digest,'source gap or broken chain')
      const {type,id,data,content,deleted,h}=v
      const position=head(v)
      update(i,[type,id],{...position,type,id,data,content,deleted,h})
      for(const rel of v.rels) update(i,[type,id,rel.verb,rel.ref],{...position,type,id,...rel})
      digest=v.digest
    }
    assert(String(seq)===end.seq && digest===end.digest,'source head mismatch')
  }
  assert.equal(m.positions,r.total,'incomplete vector')
  db.exec('COMMIT; PRAGMA query_only=ON')
}

function* pages(db:DatabaseSync) {
  let rows:Version[]=[],bytes=2,links=0
  for(const row of db.prepare('SELECT raw,bytes FROM versions ORDER BY writer,seq').iterate()) {
    const {raw,bytes:length}=row as Entry
    const v:Version=JSON.parse(raw)
    if(rows.length===pageRows || bytes+length+1>pageBytes || links+v.rels.length>maxLinks) {
      if(rows.length) yield {rows,bytes}
      rows=[]
      bytes=2
      links=0
    }
    bytes+=length+Number(rows.length>0)
    links+=v.rels.length
    rows.push(v)
  }
  if(rows.length) yield {rows,bytes}
}

async function isolated<T>(dir:string,use:(bucket:Bucket)=>Promise<T>) {
  const mf=new Miniflare({host:'127.0.0.1',port:0,cf:false,modules:true,compatibilityDate:'2026-07-14',
    script:'export default {fetch(){return new Response(null,{status:403})}}',
    r2Buckets:['INDEX'],r2Persist:join(dir,'r2')})
  try {return await use(await mf.getR2Bucket('INDEX'))}
  finally {await mf.dispose()}
}

async function publish(bucket:Bucket,db:DatabaseSync,r:Roster,m:Metrics,ctl:Controls) {
  const index=new Projection(bucket,{onProjection:({coordinator})=>{
    m.publishedBytes+=coordinator.putBytes
    m.putAttempts+=coordinator.putAttempts
    assert(m.publishedBytes<=512<<20,'projection write budget')
  }})
  const heads=new Map(r.heads.map(h=>[h.owner,{...h,seq:'0',digest:ZERO}]))
  let count=0,pin:Pin|undefined
  for(const {rows,bytes} of pages(db)) {
    ctl.signal?.throwIfAborted()
    assert(++m.pages<=1024 && bytes<=pageBytes,'page budget')
    count+=rows.length
    for(const v of rows) heads.set(v.owner,head(v))
    const last=count===r.total
    pin=await index.publish(r.scope,[...heads.values()],rows,{compact:last || m.pages%4===0,reverse:last})
    assert.deepEqual(pin.heads,[...heads.values()],'page vector mismatch')
    m.maxPageBytes=Math.max(m.maxPageBytes,bytes)
    m.maxPageRows=Math.max(m.maxPageRows,rows.length)
    m.peakNodeRss=Math.max(m.peakNodeRss,process.memoryUsage.rss())
    ctl.onPage?.(m.pages)
  }
  ctl.signal?.throwIfAborted()
  assert(count===r.total)
  return pin??await index.publish(r.scope,r.heads,[],{compact:true,reverse:true})
}

async function verify(bucket:Bucket,pin:Pin,db:DatabaseSync,r:Roster,m:Metrics,ctl:Controls) {
  const index=new Projection(bucket)
  const root=await latest(new Files(bucket),r.scope)
  assert(root && root.value.commit===pin.commit,'missing recovered head')
  assert.deepEqual(pin.heads,r.heads,'terminal vector mismatch')
  const lookup=db.prepare('SELECT value FROM current WHERE k=?')
  // Prove historical membership against the reopened root. Use a fresh
  // bounded file reader for each page to avoid an unbounded evidence query.
  for(const {rows} of pages(db)) {
    ctl.signal?.throwIfAborted()
    const files=new Files(bucket)
    await covered(files,root.value,rows.map(head))
    m.proofReads+=files.stats.reads
    m.proofBytes+=files.stats.bytes
  }
  for(const kind of ['where','outgoing','incoming'] as const) {
    const query=kind==='where'?{kind,where:{},includeDeleted:true}:{kind,includeDeleted:true}
    const a=await index.query([r.scope],query,{asOf:[pin.commit],atLeast:r.heads})
    assert.deepEqual(a.pins,[pin],'recovered pin changed')
    if(kind==='incoming') assert(a.stats.indexedScopes===1 && !a.stats.pendingFiles,'unindexed reverse tail')
    assert.equal(a.rows.length,kind==='where'?m.docs:m.edges,'incomplete answer')
    const seen=new Set<string>()
    for(const row of a.rows) {
      assert(('verb' in row)===(kind!=='where'),'answer kind mismatch')
      const k=JSON.stringify('verb' in row?[row.type,row.id,row.verb,row.ref]:[row.type,row.id])
      assert(!seen.has(k) && lookup.get(k)?.value===canonical(row),'shadow mismatch')
      seen.add(k)
    }
    m.queryReads+=a.stats.reads
    m.queryBytes+=a.stats.bytes
    m.peakNodeRss=Math.max(m.peakNodeRss,process.memoryUsage.rss())
  }
}

// The local window deletes its archive directory after closing. Reconstruct
// ONLY contiguous, one-owner batches named in independently sealed evidence.
// Never treat the deduplicated journal by itself as a substitute for the sink.
function windowInput(evidence:string,digest:string,dir:string) {
  const verify=()=>{
    assert(!['-wal','-shm','-journal'].some(s=>existsSync(evidence+s)),'unsettled evidence')
    assert(read(evidence,1<<30).sha===digest,'untrusted evidence')
  }
  verify()
  const db=new DatabaseSync(pathToFileURL(evidence).href+'?immutable=1&mode=ro',{readOnly:true})
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA cache_size=-4096')
    const row=db.prepare("SELECT value FROM events WHERE kind='cut' ORDER BY rowid DESC LIMIT 1").get()
    const cut=JSON.parse(String(row?.value))
    const heads:Head[]=cut.target.heads
    assert(cut.final===true && heads.length===1 && heads[0].env==='local','missing final local vector')
    const pending=new Map<string,number>(),sizes=new Set<number>()
    let bytes=0,largest=0
    for(const {key,hash,bytes:n} of db.prepare('SELECT key,hash,bytes FROM objects').iterate()) {
      assert(typeof key==='string' && member.test(key) && key===hash+'.ndjson' && typeof n==='number' &&
        Number.isSafeInteger(n) && n>0 && n<=pageBytes && !pending.has(key),'invalid evidence member')
      bytes+=n
      assert(bytes<=maxBytes && pending.size<maxFiles,'evidence budget')
      pending.set(key,n)
      sizes.add(n)
      largest=Math.max(largest,n)
    }
    const checkpoint={heads,inventorySHA256:inventory([...pending.keys()])}
    const {total}=roster(checkpoint)
    const members=join(dir,'reconstructed')
    mkdirSync(members,{mode:0o700})
    const recent:Buffer[]=[]
    let kept=0,seq=0,candidateBytes=0
    for(const {raw} of db.prepare('SELECT CASE WHEN length(CAST(raw AS BLOB))<=2097152 THEN raw ELSE NULL END raw FROM journal ORDER BY owner,seq').iterate()) {
      assert(typeof raw==='string' && ++seq<=total,'invalid retained journal')
      const b=Buffer.from(raw+'\n')
      recent.push(b)
      kept+=b.length
      while(kept>largest || recent.length>100) kept-=recent.shift()!.length
      let length=0
      for(let i=recent.length-1;i>=0;i--) {
        length+=recent[i].length
        if(!sizes.has(length)) continue
        candidateBytes+=length
        assert(candidateBytes<=1<<30,'reconstruction budget')
        const body=Buffer.concat(recent.slice(i),length)
        const key=hash().update(body).digest('hex')+'.ndjson'
        if(!pending.has(key)) continue
        assert.equal(pending.get(key),length)
        writeFileSync(join(members,key),body,{flag:'wx',mode:0o600})
        pending.delete(key)
      }
    }
    assert(seq===total && !pending.size,'incomplete retained reconstruction')
    verify()
    return {archive:members,checkpoint}
  } finally {db.close()}
}

function original(source:{archive:string,checkpoint:string,sha256:string}) {
  const parts:Buffer[]=[]
  assert(read(source.checkpoint,1<<20,b=>parts.push(Buffer.from(b))).sha===source.sha256,'untrusted checkpoint')
  const checkpoint:Checkpoint=JSON.parse(utf8.decode(Buffer.concat(parts)))
  assert.deepEqual(Object.keys(checkpoint).sort(),['heads','inventorySHA256'],'invalid checkpoint')
  return {archive:resolve(source.archive),checkpoint}
}

export async function recover(source:Source,out:string,controls:Controls={}) {
  const began=performance.now(),cpu=process.cpuUsage()
  const stats=counters()
  const dst=resolve(out)
  controls.signal?.throwIfAborted()
  assert(hex.test(source.sha256),'trusted SHA-256 required')
  const trust=source.sha256
  // Never overwrite, reuse a partial generation, or edit the source.
  const rebuilt='evidence' in source
  const origin=realpathSync(rebuilt?dirname(source.evidence):source.archive)
  const rel=relative(origin,realpathSync(dirname(dst)))
  assert(rel==='..' || rel.startsWith('..'+sep),'destination inside source')
  mkdirSync(dst,{mode:0o700})
  const {archive,checkpoint}=rebuilt?windowInput(source.evidence,trust,dst):original(source)
  const r=roster(checkpoint)
  const db=new DatabaseSync(join(dst,'staging.sqlite'))
  let pin:Pin
  try {
    initialize(db)
    Object.assign(stats,await scan(archive,checkpoint.inventorySHA256,controls.signal,writer(db,r,stats)))
    authenticate(db,r,stats)
    pin=await isolated(dst,bucket=>publish(bucket,db,r,stats,controls))
    await isolated(dst,bucket=>verify(bucket,pin,db,r,stats,controls))
    assert.deepEqual(await scan(archive,checkpoint.inventorySHA256,controls.signal),
      {files:stats.files,inputBytes:stats.inputBytes},'inventory changed during recovery')
  } finally { db.close() }
  controls.signal?.throwIfAborted()
  const result={schema:1,source:rebuilt?'reconstructed':'local',trust,inventorySHA256:checkpoint.inventorySHA256,
    pin,stats,elapsedMs:performance.now()-began,nodeCpu:process.cpuUsage(cpu)}
  const bytes=JSON.stringify(result)+'\n'
  const temp=join(dst,'.verified.tmp')
  writeFileSync(temp,bytes,{flag:'wx',mode:0o600,flush:true})
  linkSync(temp,join(dst,'verified.json'))
  unlinkSync(temp)
  return {source:result.source,sha256:hash().update(bytes).digest('hex'),stats,elapsedMs:result.elapsedMs,nodeCpu:result.nodeCpu}
}

if(import.meta.main) {
  const [mode,file,a,b,c]=process.argv.slice(2)
  assert(mode==='--local' && process.argv.length===7 || mode==='--window' && process.argv.length===6,
    'paged-recovery.ts --local ARCHIVE CHECKPOINT CHECKPOINT_SHA256 EMPTY_DEST | --window EVIDENCE EVIDENCE_SHA256 EMPTY_DEST')
  const result=mode==='--local'?await recover({archive:file,checkpoint:a,sha256:b},c)
    :await recover({evidence:file,sha256:a},b)
  console.log(JSON.stringify(result))
}
