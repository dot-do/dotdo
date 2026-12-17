// Benchmark-only event loop witness. No polling, storage, network or application
// imports on module load. Only the explicit start below launches a timer peer.
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads'

const periodMs=50, thresholdMs=100, keep=8, maxGaps=4096
const tag='dotdo-bench-stall-v1'
const phases=['sample','arrival','send','attempt','receipt','record','source','sink','object','sql',
  'history','capture','retry','publish','query','observe','driver'] as const
export type StallPhase=typeof phases[number]
type Stamp={perfMs:number,utc:number}
type Interval={start:Stamp,end:Stamp,ms:number}
type Aggregate={count:number,totalMs:number,maxMs:number,top:Interval[]}
const stamp=():Stamp=>({perfMs:performance.now(),utc:Date.now()})
const aggregate=():Aggregate=>({count:0,totalMs:0,maxMs:0,top:[]})
function add(target:Aggregate,start:Stamp,end:Stamp) {
  const ms=end.perfMs-start.perfMs
  if(!(ms>=0 && Number.isFinite(ms) && Number.isSafeInteger(start.utc) && Number.isSafeInteger(end.utc)))
    throw Error('stall_clock')
  target.count++
  target.totalMs+=ms
  target.maxMs=Math.max(target.maxMs,ms)
  const top=target.top
  if(top.length===keep && ms<=top[keep-1].ms) return
  let i=top.length
  while(i && ms>top[i-1].ms) i--
  top.splice(i,0,{start,end,ms})
  if(top.length>keep) top.pop()
}

function heartbeat() {
  const start=stamp(),gaps=aggregate()
  let last=start,ticks=0,maxGapMs=0
  const intervals:Interval[]=[]
  function beat(){
    const end=stamp()
    const ms=end.perfMs-last.perfMs
    ticks++
    maxGapMs=Math.max(maxGapMs,ms)
    if(ms>=thresholdMs) {
      add(gaps,last,end)
      if(intervals.length<maxGaps) intervals.push({start:last,end,ms})
    }
    last=end
  }
  const timer=setInterval(beat,periodMs)
  return ()=>{
    clearInterval(timer)
    beat() // also catch stalls immediately followed by close()
    return {summary:{start,end:last,ticks,maxGapMs,gaps},intervals}
  }
}
type Trace=ReturnType<ReturnType<typeof heartbeat>>

// Classify by elapsed time only. Never synthesize or sort by UTC. Overlapping
// missed deadlines can have independent causes. Keep the actual sampled stamps.
export function correlateGaps(main:Trace,peer:Trace) {
  const mixed=aggregate(),mainOnly=aggregate()
  const complete=main.intervals.length===main.summary.gaps.count && peer.intervals.length===peer.summary.gaps.count
  let i=0
  for(const gap of main.intervals) {
    while(i<peer.intervals.length && peer.intervals[i].end.perfMs<=gap.start.perfMs+periodMs) i++
    let paired=false
    for(let j=i;j<peer.intervals.length;j++) {
      const other=peer.intervals[j]
      if(other.start.perfMs+periodMs>=gap.end.perfMs) break
      const start=gap.start.perfMs>other.start.perfMs ? gap.start : other.start
      const end=gap.end.perfMs<other.end.perfMs ? gap.end : other.end
      if(end.perfMs-start.perfMs>periodMs) {
        add(mixed,start,end)
        paired=true
      }
    }
    // Omit negatives when either retained trace has overflowed.
    if(!paired && complete && gap.start.perfMs>=peer.summary.start.perfMs && gap.end.perfMs<=peer.summary.end.perfMs)
      add(mainOnly,gap.start,gap.end)
  }
  return {complete,mixed,mainOnly}
}

if(!isMainThread && workerData===tag && import.meta.main) {
  const port=parentPort!
  const finish=heartbeat()
  port.once('message',()=>{
    port.postMessage(finish())
    port.close()
  })
  port.postMessage(performance.timeOrigin)
}

export type StallSummary={
  schema:1,timeOrigin:number,periodMs:number,thresholdMs:number,keep:number,
  main:Trace['summary'],peer:Trace['summary'],correlation:ReturnType<typeof correlateGaps>,
  phases:Partial<Record<StallPhase,Aggregate>>,unfinished:number
}
export interface StallWitness {
  span<T>(phase:StallPhase,action:()=>T):T
  begin(phase:StallPhase):()=>void
  close():Promise<StallSummary>
}

// The timer peer runs the same TypeScript module with an empty environment.
// Its only inputs are the constant startup tag and a shutdown message.
export async function startStallWitness():Promise<StallWitness> {
  const worker=new Worker(new URL(import.meta.url),{env:{},execArgv:[],workerData:tag})
  let failed=false
  worker.on('error',()=>{failed=true})
  worker.on('exit',()=>{failed=true})
  function receive<T>():Promise<T> {
    return new Promise((resolve,reject)=>{
      if(failed) { reject(Error('stall_peer')); return }
      const timeout=setTimeout(rejectPeer,5000)
      function clean(){
        clearTimeout(timeout)
        worker.off('message',accept)
        worker.off('exit',rejectPeer)
        worker.off('error',rejectPeer)
      }
      function rejectPeer(){ clean();reject(Error('stall_peer')) }
      function accept(value:T){ clean();resolve(value) }
      worker.once('message',accept)
      worker.once('exit',rejectPeer)
      worker.once('error',rejectPeer)
    })
  }
  try {
    const origin=await receive<number>()
    if(origin!==performance.timeOrigin) throw Error('stall_origin')
  } catch(error) {
    await worker.terminate()
    throw error
  }
  const finish=heartbeat()
  const totals:StallSummary['phases']={}
  let pending=0,closing:Promise<StallSummary>|undefined
  function begin(phase:StallPhase) {
    if(closing || !phases.includes(phase)) throw Error('stall_phase')
    const target=totals[phase]??=aggregate()
    let done=false
    pending++
    const start=stamp()
    return ()=>{
      if(done || closing) throw Error('stall_interval')
      done=true
      pending--
      add(target,start,stamp())
    }
  }
  async function close():Promise<StallSummary> {
    const main=finish()
    try {
      const result=receive<Trace>()
      worker.postMessage(null)
      const peer=await result
      return {schema:1,timeOrigin:performance.timeOrigin,periodMs,thresholdMs,keep,main:main.summary,
        peer:peer.summary,correlation:correlateGaps(main,peer),phases:totals,unfinished:pending}
    } finally { await worker.terminate() }
  }
  return {
    begin,
    span(phase,action){
      const end=begin(phase)
      try { return action() } finally { end() }
    },
    close:()=>closing??=close()
  }
}
