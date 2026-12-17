import {Buffer} from 'node:buffer'
import {createHash} from 'node:crypto'
import {canonical,routeKey,sha256,verifyVersion,type Version} from 'digital-objects/durable-contract'
import {decode} from './decode.ts'

// One immutable batch represents an ordered interval of one physical journal.
// Only the SHA determines the key. No bucket, path or URL is taken from a row.
const schema = 'segment/ndjson-v1'
const maxRows = 4096
const maxBytes = 8 << 20
const scanBytes = 16 << 20
const maxObjects = 512
const maxExpanded = 32_768

interface Bucket {
  put(key:string,body:string,options:{sha256:string,onlyIf:{etagDoesNotMatch:'*'}}):Promise<{size:number}|null>
  get(key:string):Promise<{size:number,arrayBuffer():Promise<ArrayBuffer>,body?:{cancel():Promise<void>}}|null>
}
interface Stream {
  send(batch:{payload:string}[]):Promise<void>
}
export interface SealedNotice {
  schema:typeof schema
  route:string
  first:string
  last:string
  prev:string
  digest:string
  count:number
  bytes:number
  sha:string
}
export function sealedMeter() {
  return {putAttempts:0,putBytes:0,reused:0,getAttempts:0,getBytes:0,sendAttempts:0,
    announcedRows:0,noticeCount:0,noticeBytes:0,expandedNotices:0,expandedRows:0}
}
export type SealedMeter = ReturnType<typeof sealedMeter>

const key = (notice:SealedNotice)=>'segments/'+notice.sha+'.ndjson'
function budget(condition:boolean) {
  if (!condition) throw Error('archive_budget')
}

function notice(start:Version,end:Version,count:number,bytes:number,sha:string):SealedNotice {
  return {schema,route:sha256(routeKey(start)),first:start.seq,last:end.seq,prev:start.prev,
    digest:end.digest,count,bytes,sha}
}

function contiguous(previous:Version|undefined,row:Version) {
  if (previous && (routeKey(previous)!==routeKey(row) || BigInt(previous.seq)+1n!==BigInt(row.seq) ||
      row.prev!==previous.digest)) throw Error('invalid_segment_chain')
}

function prepare(rows:Version[]) {
  if (!rows.length) throw Error('empty_segment')
  budget(rows.length<=maxExpanded)
  const parts:{body:string,notice:SealedNotice}[] = []
  let from=0, bytes=0, total=0
  const lines:string[] = []
  function finish(end:number) {
    const body=lines.join('')
    parts.push({body,notice:notice(rows[from],rows[end-1],end-from,bytes,sha256(body))})
    from=end
    bytes=0
    lines.length=0
  }
  for (const [i,row] of rows.entries()) {
    verifyVersion(row)
    contiguous(rows[i-1],row)
    const line=canonical(row)+'\n'
    const size=Buffer.byteLength(line)
    total+=size
    budget(size<=maxBytes && total<=scanBytes)
    if (lines.length===maxRows || bytes+size>maxBytes) finish(i)
    lines.push(line)
    bytes+=size
  }
  finish(rows.length)
  return parts
}

// The checksum is over the actual object bytes. Successful delivery, a name,
// an ETag or a repeated notice alone never proves the private log is intact.
async function read(bucket:Bucket,n:SealedNotice,meter:SealedMeter) {
  budget(meter.getAttempts<maxObjects && meter.getBytes+n.bytes<=scanBytes)
  meter.getAttempts++
  const object=await bucket.get(key(n))
  if (!object) throw Error('unavailable: missing sealed segment')
  if (object.size!==n.bytes) {
    await object.body?.cancel()
    throw Error('invalid_segment_size')
  }
  const bytes=new Uint8Array(await object.arrayBuffer())
  meter.getBytes+=bytes.byteLength
  if (bytes.byteLength!==n.bytes || createHash('sha256').update(bytes).digest('hex')!==n.sha)
    throw Error('invalid_segment_checksum')
  return bytes
}

/** The owner journal retains unacknowledged positions. A retry can reissue
 * exactly the same notice, or announce a differently split overlapping tail.
 */
export async function sendSealed(bucket:Bucket,stream:Stream,rows:Version[],meter=sealedMeter()):Promise<void> {
  const parts=prepare(rows)
  const batch:{payload:string}[]=[]
  for (const {body,notice:n} of parts) {
    meter.putAttempts++
    meter.putBytes+=n.bytes
    const created=await bucket.put(key(n),body,{sha256:n.sha,onlyIf:{etagDoesNotMatch:'*'}})
    if (!created) {
      await read(bucket,n,meter)
      meter.reused++
    } else if (created.size!==n.bytes) throw Error('invalid_segment_size')
    batch.push({payload:canonical(n)})
  }
  meter.sendAttempts++
  meter.announcedRows+=rows.length
  meter.noticeCount+=batch.length
  meter.noticeBytes+=batch.reduce((total,row)=>total+Buffer.byteLength(JSON.stringify(row))+1,0)
  await stream.send(batch)
}

const hex = (s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)
const seq = (s:unknown)=>typeof s==='string' && /^[1-9][0-9]{0,19}$/.test(s) && BigInt(s)<1n<<64n

function parseNotice(payload:unknown):SealedNotice {
  if (typeof payload!=='string' || payload.length>1024) throw Error('invalid_segment_notice')
  const n:SealedNotice=JSON.parse(payload)
  if (n?.schema!==schema || Object.keys(n).sort().join(',')!=='bytes,count,digest,first,last,prev,route,schema,sha' ||
      ![n.route,n.prev,n.digest,n.sha].every(hex) || !seq(n.first) || !seq(n.last) ||
      !Number.isSafeInteger(n.count) || n.count<=0 || n.count>maxRows ||
      BigInt(n.last)-BigInt(n.first)+1n!==BigInt(n.count) ||
      !Number.isSafeInteger(n.bytes) || n.bytes<=0 || n.bytes>maxBytes || canonical(n)!==payload)
    throw Error('invalid_segment_notice')
  return n
}

// JSON.parse collapses duplicate keys. Count field separators outside strings
// so an earlier payload cannot be hidden behind a second one in the wrapper.
function fields(line:string) {
  let quoted=false, count=0, separators=0
  for (let i=0;i<line.length;i++) {
    if (quoted && line[i]==='\\') i++
    else if (line[i]==='"') quoted=!quoted
    else if (!quoted && line[i]===':') count++
    else if (!quoted && line[i]===',') budget(++separators<maxObjects)
  }
  return count
}

function parseWrapped(text:string) {
  budget(Buffer.byteLength(text)<=scanBytes)
  const notices:SealedNotice[]=[]
  let start=0
  while (start<text.length) {
    const end=text.indexOf('\n',start)
    const line=text.slice(start,end===-1?text.length:end)
    start=end===-1?text.length:end+1
    // A pathological wrapper must not allocate an unbounded JSON array.
    budget(line.length<=maxObjects*8192)
    const count=fields(line)
    budget(count<=maxObjects-notices.length)
    if (!count) throw Error('invalid_segment_wrapper')
    const envelope=JSON.parse(line)
    const group=Array.isArray(envelope)?envelope:[envelope]
    if (count!==group.length) throw Error('invalid_segment_wrapper')
    for (const item of group) {
      if (!item || Object.keys(item).length!==1) throw Error('invalid_segment_wrapper')
      notices.push(parseNotice(item.payload))
    }
  }
  if (!notices.length) throw Error('invalid_segment_wrapper')
  return notices
}

/** Pass a shared fresh meter for each complete intake scan, across all files.
 * Expand only notices actually discovered in the private Pipelines sink.
 * The caller must still audit the authoritative roster, chain and suffix.
 */
export async function expandSealed(bucket:Bucket,text:string,meter=sealedMeter()):Promise<Version[]> {
  const notices=parseWrapped(text)
  const result:Version[]=[]
  const positions=new Map<string,string>()
  for (const n of notices) {
    budget(meter.expandedRows+n.count<=maxExpanded)
    const bytes=await read(bucket,n,meter)
    // Reject false counts before splitting the object into UTF-8 records.
    let lines=0
    for (let i=bytes.indexOf(10);i!==-1;i=bytes.indexOf(10,i+1)) {
      if (++lines>n.count) throw Error('invalid_segment_interval')
    }
    if (lines!==n.count || bytes.at(-1)!==10) throw Error('invalid_segment_interval')
    const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
    if (raw.trimEnd().length!==raw.length-1) throw Error('invalid_segment_encoding')
    const batch=decode(raw,false)
    if (canonical(notice(batch[0],batch.at(-1)!,batch.length,bytes.byteLength,n.sha))!==canonical(n))
      throw Error('invalid_segment_interval')
    for (const [i,row] of batch.entries()) {
      contiguous(batch[i-1],row)
      const at=n.route+'/'+row.seq
      if (positions.has(at) && positions.get(at)!==row.digest) throw Error('conflicting_replay')
      positions.set(at,row.digest)
      result.push(row)
    }
    meter.expandedNotices++
    meter.expandedRows+=batch.length
  }
  return result
}
