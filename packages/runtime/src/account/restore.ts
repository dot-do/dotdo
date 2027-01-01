import type {Answer, At, Bodies, Call, Refused} from './contract.ts'

export type Send = <C extends Call>(call:C, at:At, body:Bodies[C]) => Promise<any>

/** Repeat until the answer is known. Every call is safe to repeat unchanged. */
export function connect(url:string, token:string, tries=5):Send {
  return async (call,at,body)=>{
    for (let left=tries;;left--) {
      let status=0
      try {
        const res=await fetch(new URL('/v1/'+call,url),{method:'POST',redirect:'error',signal:AbortSignal.timeout(30_000),
          headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({at,body})})
        status=res.status
        if (status<500) return await res.json() as Answer
        await res.body?.cancel()
      } catch { /* unknown outcome: repeat */ }
      if (left<=1) throw Error('unavailable: HTTP '+status)
      await new Promise(done=>setTimeout(done,200*(tries-left+1)))
    }
  }
}

/** Copy an account into its next epoch, then switch. Run it again after any interruption. */
export async function restore(send:Send, at:At, epoch:number, source:Send=send) {
  const copy=async(after:string, enough:number)=>{
    for (;;) {
      const page=await source('export',at,{epoch,after,limit:1000})
      if (!page.ok) throw Error('export: '+page.reason)
      if (!page.rows.length) return after
      const got=await send('import',at,{epoch:epoch+1,rows:page.rows,results:page.results}) as Refused|{ok:true}
      // An earlier run already switched. The next step confirms it.
      if (!got.ok && got.reason==='already_active') return after
      if (!got.ok) throw Error('import: '+got.reason)
      after=page.next
      if (page.rows.length<enough) return after
    }
  }
  // Most of the copy runs while the account still serves. A busy account never
  // runs out of new entries, so stop once a page is small and seal it.
  let after=await copy('0:0',100)
  for (let pass=0;;pass++) {
    const moved=await send('move',at,{epoch})
    if (moved.ok) return moved as {ok:true,epoch:number}
    if (moved.reason!=='import_incomplete' || pass) throw Error('move: '+moved.reason)
    after=await copy(after,0)
  }
}
