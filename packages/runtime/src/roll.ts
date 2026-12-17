import {gunzipSync} from 'node:zlib'

// Pipelines may append several independently compressed members to one
// object. A WHATWG DecompressionStream rejects bytes after the first one.
// https://developers.cloudflare.com/workers/runtime-apis/nodejs/zlib/
export async function readRoll(body:ReadableStream<Uint8Array>,gzip:boolean,maxBytes:number,stored:number) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes<1 || maxBytes>16<<20) throw Error('archive_budget')
  const limit=gzip?8<<20:Math.min(maxBytes,8<<20)
  if (!Number.isSafeInteger(stored) || stored<1 || stored>limit) throw Error('archive_budget')
  const reader=body.getReader()
  const raw=new Uint8Array(stored)
  let size=0
  for (;;) {
    const {done,value}=await reader.read()
    if (done) break
    if (size+value.byteLength>stored) {
      await reader.cancel()
      throw Error('archive_budget')
    }
    raw.set(value,size)
    size+=value.byteLength
  }
  if (size!==stored) throw Error('incomplete_roll')
  let decoded:Uint8Array=raw
  if (gzip) {
    // zlib accepts a zero byte as padding and can silently ignore another
    // member after it. Require the engine to consume the entire R2 object.
    // @types/node 22 omits the synchronous info overload.
    const {engine,buffer}=gunzipSync(raw,{maxOutputLength:maxBytes,info:true}) as unknown as
      {engine:{bytesWritten:number},buffer:Uint8Array}
    if (engine?.bytesWritten!==stored) throw Error('incomplete_roll')
    decoded=buffer
  }
  if (decoded.byteLength>maxBytes) throw Error('archive_budget')
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(decoded)
  return {text,bytes:decoded.byteLength}
}
