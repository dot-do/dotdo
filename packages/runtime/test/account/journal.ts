import {canonical, sealVersion, sha256, ZERO, type Version} from 'digital-objects/durable-contract'
import type {At} from '../../src/account/contract.ts'
import {answerHash} from './start.ts'

/** A valid journal of any size, without making each call: `open` holds, then `charges` paid actions. */
export function journal(at:At, charges:number, open=0):Version[] {
  const rows:Version[]=[], ts=Date.now()-1000
  const add=(event:string,type:string,id:string,body:object,act:string[],step=0)=>rows.push(sealVersion({
    tenant:at.tenant,env:at.env,ns:at.ns,branch:'main',variant:'control',owner:at.account,obj:'x'.repeat(64),gen:1,epoch:1,
    seq:String(rows.length+1),prev:rows.at(-1)?.digest ?? ZERO,ts,actor:'platform',session:crypto.randomUUID(),
    act:JSON.stringify(act),step,source:'digital-objects',type,id,event,deleted:0,rels:[],data:canonical(body),content:''}))
  const lines=[{meter:'spend',amount:'1'}]
  const reserve=(id:string)=>add('reserve','action',id,{id,attempt:'a',grant:'key_1',operation:'lookup',anyOf:[lines],
    ttlMs:3_600_000,requestHash:sha256('question')},[id,'a'])
  add('putGrant','grant','key_1',{id:'g',grant:'key_1',operations:['lookup'],expiresAt:null},['g'])
  add('setMeter','meter','spend',{id:'m',meter:'spend',period:'none',limit:'1000000000'},['m'])
  for (let i=0;i<open;i++) reserve('open_'+i)
  for (let i=0;i<charges;i++) {
    const id='paid_'+i
    reserve(id)
    add('commit','action',id,{id,attempt:'a',lines,resultHash:answerHash},[id,'a'],1)
  }
  return rows
}
