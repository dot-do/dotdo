import {test} from 'node:test'
import assert from 'node:assert/strict'
import {steps, type Ordering, type Outcome, type Step} from './orderings.ts'
import {start} from './start.ts'

// Every ordering of up to this many steps, from an idle account and from a move held before one of its calls.
const depth=Number(process.env.DEPTH ?? 2), processes=Number(process.env.PROCESSES ?? 2)
// What a whole move calls, on which epoch. Held before a call that only reads, the orderings are a step shorter.
const calls=['tip1','holding2','holding1','page1','receive2','tip1','holding2','claim2','seal1','activate2','tip1','holding2','seal1']
const changing=/receive|claim|seal|activate/
const sequences=(length:number):Step[][]=>length ? sequences(length-1).flatMap(s=>steps.map(step=>[...s,step])) : [[]]

test('no ordering of charges, copies, moves and lost storage breaks an account or hides a loss',async()=>{
  const orders:Ordering[]=[]
  for (const pause of [null,...calls.keys()]) {
    const deep=pause===null || changing.test(calls[pause]) ? depth : depth-1
    for (let length=0;length<=deep;length++) for (const list of sequences(length)) {
      const open=pause!==null || list.includes('step')
      for (const end of open ? ['finish','killed'] as const : ['finish'] as const) orders.push({pause,steps:list,end})
    }
  }
  const began=Date.now(), failed=new Map<string,string[]>(), ways=new Map<string,number>(), batch=40
  let next=0, whole:string[]=[]
  await Promise.all(Array.from({length:processes},async()=>{
    const dev=await start()
    try {
      for (let from;(from=next)<orders.length;) {
        next+=batch
        // The local runtime resets some long requests on a connection that is used again.
        const part=orders.slice(from,from+batch), res=await dev.post('/orderings',JSON.stringify({from,orders:part}),{connection:'close'})
        if (!res.ok) throw Error(await res.text())
        const out=await res.json() as Outcome[]
        assert.equal(out.length,part.length)
        out.forEach(({problems,how,calls},i)=>{
          if (part[i].pause===0 && !part[i].steps.length && part[i].end==='finish') whole=calls
          ways.set(how,(ways.get(how) ?? 0)+1)
          for (const p of problems) failed.set(p,[...failed.get(p) ?? [],JSON.stringify(part[i])])
        })
      }
    } finally { await dev.close() }
  }))
  console.log(JSON.stringify({depth,orderings:orders.length,seconds:Math.round((Date.now()-began)/1000),recovery:Object.fromEntries(ways)}))
  assert.deepEqual(whole,calls)
  assert.equal(failed.size,0,[...failed].map(([p,list])=>`${list.length} x ${p}, such as ${list[0]}`).join('\n'))
})
