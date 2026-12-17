// One activity window per active owner. No alarm or repeating timer.
// Windows are best effort. Never use these counts for billing or routing.
export function activity({binding,key,scope,physical,epoch,now=Date.now,interval=60000}){
  if(!binding?.send || !key || !scope || !physical || !Number.isSafeInteger(epoch) || epoch<1)
    throw Error('missing telemetry configuration')
  const bytes=new TextEncoder()
  const secret=crypto.subtle.importKey('raw',bytes.encode(key),{name:'HMAC',hash:'SHA-256'},false,['sign'])
  const tag=async (kind,id)=>{
    const sig=await crypto.subtle.sign('HMAC',await secret,bytes.encode(JSON.stringify([kind,id])))
    return Array.from(new Uint8Array(sig).slice(0,16),b=>b.toString(16).padStart(2,'0')).join('')
  }
  const instance=crypto.randomUUID()
  let start=now(), count=0, writes=0, failures=0, serial=0
  return {
    record({write=false,failed=false}={}){
      count++
      writes+=Number(write===true)
      failures+=Number(failed===true)
      return now()-start>=interval
    },
    async flush(reason,colo=null){
      if(!['wake','activity','demand'].includes(reason) ||
        !(colo===null || (typeof colo==='string' && /^[A-Z]{3}$/.test(colo))))throw Error('bad sample')
      const end=now()
      if(reason==='activity' && (!count || end-start<interval))return false
      // Rotate before yielding, so concurrent calls cannot report the same window twice.
      const event={version:1,id:instance+'-'+serial++,reason,colo:colo??'',epoch,
        start_ms:start,end_ms:end,requests:count,write_attempts:writes,errors:failures}
      start=end
      count=writes=failures=0
      try{
        const [object_tag,owner_tag]=await Promise.all([tag('object',scope),tag('owner',[scope,physical])])
        await binding.send([{...event,object_tag,owner_tag}])
        return true
      }catch{return false}
    }
  }
}
