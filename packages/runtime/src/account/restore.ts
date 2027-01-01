import {parseCursor, type Answer, type At, type Bodies, type Call, type Cut, type Lost, type Refused} from './contract.ts'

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

/**
 * Copy an account into its next epoch, then switch. Run it again after any
 * interruption. Most of the copy runs while the account serves. It ends at the
 * first page that reaches the last entry, and `move` copies what came after.
 *
 * With `source`, the entries come from somewhere else, because the original is
 * damaged. The switch then names the source's last entry, and happens only there.
 * Any page that is refused ends the restore before a switch.
 */
export async function restore(send:Send, at:At, epoch:number, source?:Send) {
  let expect:Cut|undefined
  for (let after='0:0';;) {
    const page=await (source ?? send)('export',at,{epoch,after,limit:1000})
    if (!page.ok) throw Error('export: '+page.reason)
    const got=await send('import',at,{epoch:epoch+1,rows:page.rows,results:page.results}) as Refused|{ok:true}
    if (!got.ok) throw Error('import: '+got.reason)
    after=page.next
    if (after!==page.head && page.rows.length) continue
    if (after!==page.head) throw Error('export: ended early')
    if (source) expect={...parseCursor(page.head),digest:page.digest}
    break
  }
  const moved=await send('move',at,{epoch,...(expect && {expect})}) as Refused|{ok:true,epoch:number,lost?:Lost}
  if (!moved.ok) throw Error('move: '+moved.reason)
  return moved
}

/** Recompute every balance. Repeats the call until the whole journal has been replayed. */
export async function check(send:Send, at:At, epoch:number):Promise<{ok:boolean,reason?:string,through?:string,equal?:boolean,problem?:string}> {
  for (;;) {
    const answer=await send('check',at,{epoch})
    if (!answer.ok || answer.done) return answer
  }
}
