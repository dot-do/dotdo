import {cursorOf, type At, type Cut, type Lost, type Refused} from './contract.ts'
import type {Account} from './object.ts'

const pages = 20

/**
 * Switch an account to its next epoch. The original keeps serving until the
 * next epoch has shown that it holds the original's last entry, and is sealed
 * only if that is still its last entry. Every refusal leaves it serving.
 */
export async function move(at:At, epoch:number, old:Account, next:Account, abandon?:{seq:string,digest:string})
  :Promise<Refused|{ok:true,epoch:number,lost?:Lost}> {
  for (let page=0,caught=0;page<pages;page++) {
    const tip=await old.tip(at,epoch)
    if (!tip.ok) return tip
    const copy=await next.holding(at,epoch+1,[tip.head,tip.base])
    if (!copy.ok) return copy
    const switchOver=async(lost?:Lost)=>{
      const sealed=await old.seal(at,epoch,tip.head)
      if (!sealed.ok) return sealed
      const started=await next.activate(at,epoch+1,lost && tip.head)
      return started.ok && lost ? {...started,lost} : started
    }
    if (copy.digests[0]===tip.head.digest) {
      const done=await switchOver()
      if (done.ok || done.reason!=='head_moved') return done
      if (++caught>1) await old.pause(at,epoch)
      continue
    }
    // Is the copy merely behind, or has it a different history?
    const ahead=copy.head.epoch===epoch && BigInt(copy.head.seq)>=BigInt(tip.head.seq)
    const same=await old.holding(at,epoch,[copy.head])
    if (!same.ok) return same
    if (copy.active || ahead || (copy.head.seq!=='0' && same.digests[0]!==copy.head.digest)) {
      // Entries of an earlier epoch differ. No choice here can name all that would be lost.
      if (copy.digests[1]!==tip.base.digest) return {ok:false,reason:'invalid_export'}
      const lost=await difference(at,epoch,old,next,tip.head,copy.head)
      if (abandon?.seq===tip.head.seq && abandon.digest===tip.head.digest) return switchOver(lost)
      return {ok:false,reason:copy.active ? 'already_active' : 'diverged',head:tip.head,lost}
    }
    const rest=await old.page(at,epoch,cursorOf(copy.head),1000,true)
    if (!rest.ok) return rest
    const taken=await next.receive(at,epoch+1,rest.rows,rest.results!)
    if (!taken.ok) return taken
    // Once the copy keeps reaching the end and new entries keep arriving, hold them off briefly.
    if (rest.next===rest.head && ++caught>1) await old.pause(at,epoch)
  }
  return {ok:false,reason:'import_incomplete'}
}

/** Equal digests mean equal history up to that entry, so the fork can be found by halving. */
async function difference(at:At, epoch:number, old:Account, next:Account, head:Cut, copy:Cut):Promise<Lost> {
  let same=0, differs=Number(head.seq)
  if (copy.epoch===epoch) differs=Math.min(differs,Number(copy.seq)+1)
  else differs=1
  while (differs-same>1) {
    const cut={epoch,seq:String(Math.floor((same+differs)/2))}
    const [mine,theirs]=await Promise.all([old.holding(at,epoch,[cut]),next.holding(at,epoch+1,[cut])])
    if (!mine.ok || !theirs.ok) throw Error('unavailable')
    if (mine.digests[0]===theirs.digests[0]) same=Number(cut.seq)
    else differs=Number(cut.seq)
  }
  return {count:Number(head.seq)-same,from:cursorOf({epoch,seq:String(same+1)}),through:cursorOf(head)}
}
