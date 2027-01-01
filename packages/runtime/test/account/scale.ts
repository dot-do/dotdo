// Times reserve against open holds, and check, import and live calls against a long journal.
//   node test/account/scale.ts [entries]
import {check, restore} from '../../src/account/restore.ts'
import {journal} from './journal.ts'
import {account, at, start} from './start.ts'

const dev=await start(), entries=Number(process.argv[2] ?? 50_000)
const round=(n:number)=>Math.round(n*10)/10
const quantiles=(list:number[])=>{
  const sorted=[...list].sort((a,b)=>a-b)
  return {p50:round(sorted[sorted.length>>1]),p95:round(sorted[Math.floor(sorted.length*.95)]),max:round(sorted.at(-1)!)}
}
const timed=async<T>(list:number[],work:()=>Promise<T>)=>{
  const began=performance.now(), answer=await work()
  list.push(performance.now()-began)
  return answer
}
const load=async(name:string,charges:number,open:number)=>{
  const where={...at,account:name}, rows=journal(where,charges,open), pages:number[]=[]
  for (let i=0;i<rows.length;i+=1000) {
    const got=await timed(pages,()=>dev.send('import',where,{epoch:2,rows:rows.slice(i,i+1000),results:[]}))
    if (!got.ok) throw Error(got.reason)
  }
  const {seq,digest}=rows.at(-1)!, moved=await dev.send('move',where,{epoch:1,expect:{epoch:1,seq,digest}})
  if (!moved.ok) throw Error(moved.reason)
  return {...account(dev.send,where),where,pages}
}
for (const open of [10,900]) {
  const a=await load('open_'+open,0,open), reserve:number[]=[], refused:number[]=[]
  for (let i=0;i<99;i++) if (!(await timed(reserve,()=>a.reserve('r'+i,'a','1'))).ok) throw Error('refused')
  for (let i=0;i<99;i++) await timed(refused,()=>a.reserve('x'+i,'a','9999999999'))
  console.log(JSON.stringify({openHolds:open,reserveMs:quantiles(reserve),overLimitMs:quantiles(refused)}))
}
const a=await load('long',entries>>1,10), steps:number[]=[], live:number[]=[]
let done=false
const customer=(async()=>{ while (!done) await timed(live,()=>a.reserve('same','a')) })()
for (;;) {
  const answer=await timed(steps,()=>dev.objectIn(2,a.where,'check',a.where,2))
  if (answer.done) { console.log(JSON.stringify({entries,equal:answer.equal,steps:steps.length,stepMs:quantiles(steps)})); break }
}
done=true
await customer
console.log(JSON.stringify({importPageMs:quantiles(a.pages),customerDuringCheckMs:quantiles(live)}))
const began=performance.now()
await restore(dev.send,a.where,2)
console.log(JSON.stringify({restoreMs:Math.round(performance.now()-began),equal:(await check(dev.send,a.where,3)).equal}))
await dev.close()
