import {createHash,randomUUID} from 'node:crypto'
import {constants} from 'node:fs'
import {link,open,unlink} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {canonical,sha256,validateHead,verifyReceiptPage,ZERO,type Head,type ReceiptPage,type Version,type Command,type OwnerReceipt} from 'digital-objects/durable-contract'
import {connect} from './client.ts'

// Node-only operator API. The seal is useful only if retained separately
// from the file by a trusted operator. It is not an authorization token.
export interface RecoverySeal {
  format:'owner-recovery-v1'
  pin:Head
  pages:number
  bytes:number
  sha256:string
}

const maximum=512<<20, pageBytes=4<<20
function head({tenant,env,ns,branch,variant,owner,obj,gen,epoch,seq,digest}:Head):Head {
  const pin={tenant,env,ns,branch,variant,owner,obj,gen,epoch,seq,digest}
  validateHead(pin)
  return pin
}
function requireProof(ok:boolean) {
  if (!ok) throw Error('invalid_recovery_evidence')
}

type Item={page:ReceiptPage,rows:Version[]}
function chain(pin:Head) {
  let previous={...pin,seq:'0',digest:ZERO}
  let done=false
  return {
    append(item:Item) {
      requireProof(!done && Object.keys(item).sort().join(',')==='page,rows')
      const {page,rows}=item
      verifyReceiptPage(page,pin,previous,rows)
      previous=head(rows.at(-1)??previous)
      done=page.next===null
    },
    position:()=>({done,after:previous.seq})
  }
}

type Intent=Omit<Command,'session'>

// A valid document result can look like a corrupted reservation result.
// Only the independently retained operation establishes which was intended.
function matchIntent(intent:Intent,receipt:OwnerReceipt,row:Version) {
  requireProof(intent.actor===row.actor && intent.step===row.step && intent.act===row.act &&
    intent.type===row.type && intent.id===row.id && intent.event===row.event && !('session' in intent))
  const input=sha256(canonical(intent))
  requireProof(receipt.inputHash===input || receipt.inputHash===sha256(canonical({...intent,session:row.session})))
  if (intent.reserve) {
    requireProof('print' in receipt.result && receipt.result.order===intent.reserve.order)
  } else requireProof(!('print' in receipt.result))
}

/** Check a private, sealed journal and optionally resolve one retained command. */
export async function verifyRecovery(path:string,seal:RecoverySeal,intent?:Intent) {
  intent=structuredClone(intent)
  let found:OwnerReceipt|undefined
  requireProof(seal.format==='owner-recovery-v1' && seal.bytes>0 && seal.bytes<=maximum &&
    Number.isSafeInteger(seal.pages) && seal.pages>0 && /^[a-f0-9]{64}$/.test(seal.sha256))
  const proof=chain(head(seal.pin))
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const stat=await file.stat()
    requireProof(stat.isFile() && stat.size===seal.bytes)
    const hash=createHash('sha256')
    const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
    let bytes=0,pages=0,size=0
    let parts:Buffer[]=[]
    for await (const buf of file.createReadStream({autoClose:false})) {
      bytes+=buf.length
      requireProof(bytes<=seal.bytes)
      hash.update(buf)
      let pos=0
      while (pos<buf.length) {
        const lf=buf.indexOf(10,pos)
        const part=buf.subarray(pos,lf===-1?buf.length:lf)
        size+=part.length
        requireProof(size<=pageBytes)
        parts.push(part)
        if (lf===-1) break
        const text=decoder.decode(Buffer.concat(parts,size))
        let item:Item
        try { item=JSON.parse(text) } catch { throw Error('invalid_recovery_evidence') }
        requireProof(++pages<=seal.pages && text===canonical(item))
        proof.append(item)
        if (intent) for (const [i,r] of item.page.receipts.entries()) {
          if (r.key!==intent.key || r.act!==intent.act || r.step!==intent.step) continue
          requireProof(!found)
          matchIntent(intent,r,item.rows[i])
          found=r
        }
        parts=[]
        size=0
        pos=lf+1
      }
    }
    requireProof(bytes===seal.bytes && !size && pages===seal.pages && proof.position().done &&
      hash.digest('hex')===seal.sha256)
    requireProof(!intent || !!found)
    return found
  } finally {
    await file.close()
  }
}

/** Pin a single owner's historical prefix on its active incarnation. */
export async function exportRecovery(url:string,token:string,at:Head,path:string,
  options:{limit?:number,send?:typeof fetch}={}):Promise<RecoverySeal> {
  const pin=head(at)
  const {tenant,env,ns,branch,variant,owner}=pin
  const scope={tenant,env,ns,branch,variant}
  const {limit=100,send:transport=fetch}=options
  const send:typeof fetch=async(url,init)=>{
    const response=await transport(url,init)
    if (!response.ok) {
      await response.body?.cancel()
      throw Error(response.status===403?'forbidden':'receipt_export_unavailable')
    }
    const reader=response.body?.getReader()
    if (!reader) throw Error('invalid_recovery_evidence')
    let size=0
    const bytes=Buffer.allocUnsafe(pageBytes)
    for (;;) {
      const {value,done}=await reader.read()
      if (done) break
      size+=value.length
      if (!value.length || size>pageBytes) {
        await reader.cancel()
        throw Error('recovery_export_budget')
      }
      bytes.set(value,size-value.length)
    }
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,size))
    return new Response(text)
  }
  if (!Number.isSafeInteger(limit)||limit<1||limit>100) throw Error('invalid_limit')
  const client=connect(url,token,send).owner(scope,owner)
  const tmp=join(dirname(path),'.recovery-'+randomUUID())
  const file=await open(tmp,'wx',0o600)
  try {
    const proof=chain(pin)
    const hash=createHash('sha256')
    let pages=0,bytes=0
    try {
      while (!proof.position().done) {
        const {after}=proof.position()
        const res=await send(new URL('/v1/receipt-page',url),{method:'POST',redirect:'error',
          headers:{authorization:'Bearer '+token,'content-type':'application/json'},
          body:JSON.stringify({scope,owner,pin,after,limit}),signal:AbortSignal.timeout(30000)})
        const page=await res.json() as ReceiptPage
        requireProof(Array.isArray(page.receipts)&&page.receipts.length<=limit)
        const rows=page.receipts.length ? await client.history(after,page.receipts.length) : []
        proof.append({page,rows})
        const buf=Buffer.from(canonical({page,rows})+'\n')
        bytes+=buf.length
        if (bytes>maximum || buf.length>pageBytes) throw Error('recovery_export_budget')
        hash.update(buf)
        await file.writeFile(buf)
        pages++
      }
      await file.sync()
    } finally { await file.close() }
    const seal:RecoverySeal={format:'owner-recovery-v1',pin,pages,bytes,sha256:hash.digest('hex')}
    await verifyRecovery(tmp,seal)
    await link(tmp,path)
    const parent=await open(dirname(tmp),'r')
    try { await parent.sync() } finally { await parent.close() }
    return seal
  } finally { await unlink(tmp) }
}
