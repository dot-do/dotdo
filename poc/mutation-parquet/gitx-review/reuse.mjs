// Offline base-object prototype. Uses the sibling's Git header and incremental hash code.
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import ZStream from 'pako/lib/zlib/zstream.js'
import z from 'pako/lib/zlib/inflate.js'
import { deflate } from 'pako'
import { createHash } from 'node:crypto'
import { gitx } from './source.mjs'

const cap = 1<<20
export function open() {
  const db=new DatabaseSync(':memory:')
  db.exec('CREATE TABLE objects (pos INTEGER PRIMARY KEY, sha TEXT UNIQUE, kind INTEGER, raw BLOB, compressed BLOB)')
  return db
}

// Accept one synthetic SHA-1 PACK v2. A transaction protects staged rows until the
// trailer checks out. Physical DO staging across awaits would need a visibility ID.
export async function stage(db, chunks) {
  const put=db.prepare('INSERT INTO objects VALUES (?, ?, ?, ?, ?)')
  const it=chunks[Symbol.asyncIterator]()
  let block=Buffer.alloc(0)
  const hash=new gitx.StreamingSHA1()
  async function next() {
    while(!block.length){
      const {done,value}=await it.next()
      assert(!done,'truncated pack')
      block=value
    }
  }
  function take(n,include=true) {
    const bytes=block.subarray(0,n)
    if(include)hash.update(bytes)
    block=block.subarray(n)
    return bytes
  }
  async function exact(n,include=true) {
    const result=Buffer.alloc(n)
    for(let off=0;off<n;) {
      await next()
      const bytes=take(Math.min(n-off,block.length),include)
      result.set(bytes,off)
      off+=bytes.length
    }
    return result
  }
  const head=await exact(12)
  assert.equal(head.toString('ascii',0,4),'PACK')
  assert.equal(head.readUInt32BE(4),2)
  const count=head.readUInt32BE(8)
  assert(count<=4096)
  db.exec('BEGIN')
  try {
    for(let pos=0;pos<count;pos++){
      const header=[]
      do{
        await next()
        header.push(take(1)[0])
        assert(header.length<=4)
      }while(header.at(-1)&128)
      const {type,size}=gitx.decodeTypeAndSize(Uint8Array.from(header),0)
      assert(type>=1&&type<=4,'delta requires resolution')
      assert(size>=0&&size<=cap)
      const inflator=new ZStream()
      assert.equal(z.inflateInit(inflator),0)
      const raw=Buffer.alloc(size+1)
      inflator.output=raw
      inflator.avail_out=raw.length
      const parts=[]
      try {
        for(;;) {
          await next()
          inflator.input=block
          inflator.next_in=0
          inflator.avail_in=block.length
          const status=z.inflate(inflator,0)
          assert((status===0||status===1)&&inflator.next_in>0,'bad zlib stream')
          parts.push(take(inflator.next_in))
          assert(inflator.total_in<=cap+2048&&inflator.total_out<=size)
          if(status===1)break
        }
        assert.equal(inflator.total_out,size)
      } finally { z.inflateEnd(inflator) }
      const data=raw.subarray(0,size)
      const sha=new gitx.StreamingSHA1().update(Buffer.from(gitx.packObjectTypeToString(type)+' '+size+'\0')).update(data).digestHex()
      // Keep raw and compressed side-by-side for matched controls only.
      put.run(pos,sha,type,data,Buffer.concat(parts))
    }
    assert.deepEqual(await exact(20,false),Buffer.from(hash.digest()),'pack checksum')
    assert(!block.length&&(await it.next()).done,'trailing bytes')
    db.exec('COMMIT')
    return count
  } catch(err) {
    db.exec('ROLLBACK')
    throw err
  }
}

// Each pull reads at most one row. Reverse the order to force a fresh pack checksum.
export function *repack(db,{native=false,recompress=false}={}) {
  const head=Buffer.from('5041434b0000000200000000','hex')
  head.writeUInt32BE(db.prepare('SELECT count(*) AS n FROM objects').get().n,8)
  const h=(native ? createHash('sha1') : new gitx.StreamingSHA1()).update(head)
  yield head
  const rows=db.prepare(recompress
    ? 'SELECT kind,length(raw) AS size,raw FROM objects ORDER BY pos DESC'
    : 'SELECT kind,length(raw) AS size,compressed FROM objects ORDER BY pos DESC')
  for(const {kind,size,raw,compressed} of rows.iterate()) {
    const prefix=gitx.encodeTypeAndSize(kind,size)
    h.update(prefix)
    yield prefix
    const block=recompress ? deflate(raw) : compressed
    h.update(block)
    yield block
  }
  yield h.digest()
}

export async function *chunks(data,n) {
  for(let i=0;i<data.length;i+=n)yield data.subarray(i,i+n)
}
