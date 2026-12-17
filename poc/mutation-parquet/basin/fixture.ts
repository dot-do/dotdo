import { createHash } from 'node:crypto'

export const testScope=(start:number)=>({tenant:'test-org',environment:'preview',ns:'example.invalid/catalog/'+start,branch:'main',gen:1})
export const namespace='dotdo',table='mutations_v1'
export const mutationCount=2000
export const digest=(input:string)=>createHash('sha256').update(input).digest('hex')
export const fields=Object.entries({
  tenant:'string',environment:'string',ns:'string',branch:'string',gen:'int64',obj:'string',seq:'int64',
  type:'string',id:'string',ts_ms:'int64',deleted:'int64',data:'string',rels:'string',h:'string'
}).map(([name,type])=>({name,type,required:true}))

export function example(start:number){
  const scope=testScope(start)
  function make(i:number, overrides:Partial<typeof scope>={}){
    const seq=Math.floor(i/4)+1
    const owner=i%4, k=(seq-1)%400
    const deleted=Number(seq>400 && seq%2===0)
    const type=k%4===0?'Dataset':'Repository'
    const row={...scope,...overrides,obj:'source-'+owner,seq,type,id:'s'+owner+'-'+k,
      ts_ms:start+i,deleted,data:JSON.stringify({revision:seq,status:deleted?'deleted':'live',count:k}),
      rels:JSON.stringify([{verb:'type',ref:'https://schema.org.ai/'+type,deleted}])}
    return {...row,h:digest(JSON.stringify(row))}
  }
  const mutations=Array.from({length:mutationCount},(_,i)=>make(i))
  const controls=[{tenant:'other'},{branch:'variant'},{environment:'test'},{ns:'other.invalid'},{gen:2}].map(x=>make(0,x))
  return {scope,mutations,deliveries:[...mutations,...mutations.filter((_,i)=>i%10===0),...controls]}
}
