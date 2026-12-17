import assert from 'node:assert/strict'
import {request} from 'node:http'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import test from 'node:test'
import {sha256} from 'digital-objects/durable-contract'
import {posters} from './start.ts'
import {local} from '../src/local.ts'
import {connect} from '../src/client.ts'

test('streamed requests must finish within the grant lifetime and byte budget',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-auth-'))
  const token=crypto.randomUUID()
  const expires=Date.now()+4000
  const dev=await local(dir,{expires,spaces:[posters],principals:[{
    actor:'customer',session:'dev',hash:sha256(token),scopes:[posters],operate:true,write:true
  }]})
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const client=connect(dev.url,token)
  const pin=await client.sync(posters)
  const headers={'content-type':'application/json',authorization:'Bearer '+token}
  const tooMany=await fetch(new URL('/v1/query',dev.url),{method:'POST',headers,
    body:JSON.stringify({scopes:[posters],query:{kind:'point',id:'☃'.repeat(200000)}})})
  assert.equal(await tooMany.text(),'too_large')
  const late=(op:string,body:object)=>new Promise<number>((resolve,reject)=>{
    const req=request(new URL('/v1/'+op,dev.url),{method:'POST',headers},res=>{
      res.resume()
      res.on('end',()=>resolve(res.statusCode!))
    })
    req.on('error',reject)
    const data=JSON.stringify(body)
    req.write(data.slice(0,-1))
    void delay(expires-Date.now()+125).then(()=>req.end('}'))
  })
  assert(Date.now()<expires-200)
  assert.deepEqual(await Promise.all([
    late('query',{scopes:[posters],query:{kind:'where',where:{}}}),
    late('read-pin',{scope:posters,kind:'incoming',commit:pin.commit,expected:null})
  ]),[403,403])
})
