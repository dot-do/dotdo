import assert from 'node:assert/strict'

function record(value:unknown):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value)
}
function total(value:unknown) {
  if (value == null) return undefined
  assert(typeof value==='number' && Number.isSafeInteger(value) && value>=0,'invalid inventory count')
  return value
}

// Return counts and pagination only. Never include a provider response in logs.
export function inventoryPage(path:string,ok:boolean,reply:unknown) {
  assert(record(reply),'invalid inventory response')
  if (!ok || reply.success!==true) {
    const first=Array.isArray(reply.errors) ? reply.errors[0] : undefined
    return {kind:'error',code:record(first) ? Number(first.code)||null : null} as const
  }
  const result=reply.result
  if (path==='workers/subdomain') {
    assert(record(result) && (result.subdomain==null || typeof result.subdomain==='string'),'invalid subdomain')
    return {kind:'subdomain',enabled:Boolean(result.subdomain)} as const
  }
  const list=record(result) ? result.buckets : result
  assert(Array.isArray(list),'unexpected inventory response')
  const info=reply.result_info ?? {}
  assert(record(info) && (info.cursors==null || record(info.cursors)),'invalid pagination')
  const direct=info.cursor ?? ''
  const after=info.cursors?.after ?? ''
  assert(typeof direct==='string' && typeof after==='string','invalid inventory cursor')
  const cursor=direct || after
  return {kind:'list',size:list.length,cursor,pages:total(info.total_pages),count:total(info.total_count)} as const
}
