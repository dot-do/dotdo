import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import type {Session,Pair} from './cloud.ts'
const fingerprint = '8646c1593d4c9231e9c550befb9fd152b955ea1ca153c63fb08a8e7ddb62ceff'
const digest = (data:string) => createHash('sha256').update(data).digest('hex')
const host = 'https://api.cloudflare.com/client/v4'
const hexID = /^[a-f0-9]{32}$/

export async function session():Promise<Session> {
  const source = new URL('../../../poc/mutation-parquet/transport/pipeline-session.mjs',import.meta.url)
  const result = await (await import(source.href)).session()
  assert(digest(result.account) === fingerprint && result.token, 'Semantics.dev account verification failed')
  return result
}

// The R2 sink takes an access key pair, never a Wrangler OAuth bearer.
// https://developers.cloudflare.com/r2/api/tokens/#get-s3-api-credentials-from-an-api-token
export async function credentials(account:string):Promise<Pair> {
  if (process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY)
    return {access_key_id:process.env.R2_ACCESS_KEY_ID,secret_access_key:process.env.R2_SECRET_ACCESS_KEY}
  const source = new URL('../../../poc/mutation-parquet/basin/access.ts',import.meta.url)
  const proof = await (await import(source.href)).access()
  assert(proof.account === account && proof.token && proof.token !== proof.control,'Semantics.dev sink token required')
  for (const path of ['/accounts/'+account+'/tokens/verify','/user/tokens/verify']) {
    const r = await fetch(host+path,{redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{authorization:'Bearer '+proof.token}})
    const data = await r.json().catch(()=>null) as {success:boolean,result?:{status:string,id:string}}|null
    if (r.ok && data?.success && data.result?.status === 'active' && hexID.test(data.result.id))
      return {access_key_id:data.result.id,secret_access_key:digest(proof.token)}
  }
  throw Error('Semantics.dev R2 sink credential unavailable')
}
