import {canonical} from 'digital-objects/durable-contract'
import {cursorOf, type At, type Cut, type Lost, type Refused, type Start} from './contract.ts'
import type {Account} from './object.ts'

const pages = 20
const same = (a:unknown, b:unknown) => canonical(a)===canonical(b)

/**
 * Switch an account to its next epoch, which starts at one exact entry. That is
 * the original's last entry, or the one named in `expect`. The start is checked
 * in the transaction that makes the next epoch serve, so whatever else happens
 * meanwhile, it serves from there or not at all.
 *
 * Without `expect` nothing accepted can be missing. With it, whatever is missing
 * is in the reply and in the next epoch's first entry.
 */
export async function move(at:At, epoch:number, old:Account, next:Account, expect?:Cut)
  :Promise<Refused|{ok:true,epoch:number,lost?:Lost}> {
  for (let page=0,caught=0;page<pages;page++) {
    const tip=await old.tip(at,epoch)
    if (!tip.ok) return tip
    const copy=await next.holding(at,epoch+1,[tip.head,tip.base])
    if (!copy.ok) return copy
    const differs=(reason:string, lost?:Lost):Refused=>({ok:false,reason,head:tip.head,copy:copy.head,...(lost && {lost})})

    if (copy.start) {
      const {from,original=from,lost}=copy.start
      // Later entries on the old epoch are missing from this one, whoever asks.
      const known=copy.digests[0]===tip.head.digest || same(original,tip.head)
      if (!known) return differs('already_active',await difference(at,epoch,old,next,tip.head,copy.head))
      // Say again what was lost, and agree only with whoever named that start.
      if ((lost || expect) && !(expect && same(expect,from))) return differs('already_active',lost)
      const noted=await old.seal(at,epoch,tip.head,{copy:copy.copy,started:true},true)
      if (!noted.ok && noted.reason==='head_moved') continue
      return noted.ok ? {ok:true,epoch:epoch+1,...(lost && {lost})} : noted
    }

    // The next epoch may have served and then lost its storage. Nobody can count what it accepted.
    const vanished=tip.moved && (!copy.copy || tip.seal?.copy!==copy.copy || tip.seal.started)
    const exact=same(copy.head,tip.head)
    let lost:Lost|undefined
    if (!exact) {
      const behind=await old.holding(at,epoch,[copy.head])
      if (!behind.ok) return behind
      if (behind.digests[0]===copy.head.digest && tip.head.seq!=='0' && (expect ? same(expect,tip.head) : !vanished)) {
        const rest=await old.page(at,epoch,cursorOf(copy.head),1000,true)
        if (!rest.ok) return rest
        const taken=await next.receive(at,epoch+1,rest.rows,rest.results!)
        if (!taken.ok) return taken
        // Once the copy keeps reaching the end and new entries keep arriving, hold them off briefly.
        if (rest.next===rest.head && ++caught>1) await old.pause(at,epoch)
        continue
      }
      // An original that the copy contains has lost entries, perhaps more than the copy has.
      lost=copy.digests[0]===tip.head.digest
        ? {count:null,from:cursorOf({...copy.head,seq:String(BigInt(copy.head.seq)+1n)}),through:null}
        : await difference(at,epoch,old,next,tip.head,copy.head)
    }
    if (vanished) lost={count:null,from:lost?.from ?? epoch+1+':1',through:null}
    if (expect ? copy.head.epoch!==epoch || !same(expect,copy.head) : lost) return differs('diverged',lost)

    const claimed=await next.claim(at,epoch+1)
    if (!claimed.ok) return claimed
    const sealed=await old.seal(at,epoch,tip.head,{copy:copy.copy,started:false},!!expect)
    if (!sealed.ok && sealed.reason!=='head_moved') return sealed
    if (sealed.ok) {
      const first:Start={from:copy.head,...(!exact && {original:tip.head}),...(lost && {lost})}
      const started=await next.activate(at,epoch+1,copy.copy,first)
      // A discard, an import or another move came between. Look again. The original is sealed, and stays the source.
      if (!started.ok && !['import_incomplete','already_active'].includes(started.reason)) return started
      if (started.ok) continue
    } else if (++caught>1) await old.pause(at,epoch)
  }
  return {ok:false,reason:'import_incomplete'}
}

/** Equal digests mean equal history up to that entry, so the fork can be found by halving. */
async function difference(at:At, epoch:number, old:Account, next:Account, head:Cut, copy:Cut):Promise<Lost> {
  let shared=0, differs=copy.epoch===epoch ? Math.min(Number(head.seq),Number(copy.seq)+1) : 1
  while (differs-shared>1) {
    const cut={epoch,seq:String(Math.floor((shared+differs)/2))}
    const [mine,theirs]=await Promise.all([old.holding(at,epoch,[cut]),next.holding(at,epoch+1,[cut])])
    if (!mine.ok || !theirs.ok) throw Error('unavailable')
    if (mine.digests[0]===theirs.digests[0]) shared=Number(cut.seq)
    else differs=Number(cut.seq)
  }
  return {count:Number(head.seq)-shared,from:cursorOf({epoch,seq:String(shared+1)}),through:cursorOf(head)}
}
