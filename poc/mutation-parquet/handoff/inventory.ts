import {session} from '../transport/pipeline-session.mjs'
import assert from 'node:assert/strict'

export async function inventory() {
  const {account,token} = await session()
  let requests = 0
  const counts: Record<string, unknown> = {}
  for (const path of ['workers/subdomain','workers/scripts','workers/durable_objects/namespaces',
    'r2/buckets','pipelines/v1/streams','pipelines/v1/sinks','pipelines/v1/pipelines','queues']) {
    let cursor = '', count = 0, page = 0
    const cursors = new Set<string>()
    do {
      const url = new URL('https://api.cloudflare.com/client/v4/accounts/' + account + '/' + path)
      page++
      if (!['workers/scripts','workers/subdomain'].includes(path)) {
        url.searchParams.set('per_page','100')
        if (cursor) url.searchParams.set('cursor',cursor)
        else if (page > 1) url.searchParams.set('page',String(page))
      }
      assert(++requests <= 40, 'inventory request cap')
      const r = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(15000),
        headers:{authorization:'Bearer '+token}})
      const reply = await r.json() as any
      if (!r.ok || !reply.success) {
        counts[path] = {status:r.status,code:Number(reply.errors?.[0]?.code) || null}
        break
      }
      if (path==='workers/subdomain') {
        counts[path] = Boolean(reply.result?.subdomain)
        break
      }
      const list = reply.result?.buckets ?? reply.result
      assert(Array.isArray(list), 'unexpected inventory response')
      count += list.length
      const info = reply.result_info
      cursor = info?.cursor || info?.cursors?.after || ''
      if (!cursor && !(page < info?.total_pages) && !(list.length && count < info?.total_count && page < 10)) {
        counts[path] = info?.total_count == null || info.total_count === count ? count :
          {partial:count, reported:info.total_count,pages:page}
        break
      }
      assert(!cursor || !cursors.has(cursor),'repeated cursor')
      cursors.add(cursor)
    } while (true)
  }
  return {account:'Semantics.dev',checkedAt:new Date().toISOString(),counts,requests,
    sqlCredentialHint:Boolean(process.env.BASIN_ENV_FILE || process.env.WRANGLER_BASIN_SQL_AUTH_TOKEN || process.env.CF_SEMANTICS_TOKEN),
    r2PairHint:Boolean(process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY),created:0}
}

if (import.meta.main) {
  assert.deepEqual(process.argv.slice(2),['--semantics'])
  console.log(JSON.stringify(await inventory(),null,2))
}
