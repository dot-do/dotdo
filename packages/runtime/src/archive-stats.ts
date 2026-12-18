// Local host diagnostics. Never bound to a deployed Worker or a public route.
export type ArchiveScan={
  ordinal:number,startUTC:number,endUTC:number,startPerfMs:number,endPerfMs:number,
  elapsedMs:number,files:number,bytes:number,ok:boolean,perLane:Totals[]
}
export type ArchiveOptions={
  archiveLanes?:1|2|4
  archiveDiagnostics?:boolean
  onArchiveScan?:(event:ArchiveScan)=>void
}
export type Totals={files:number,bytes:number}
export type ArchiveStats={
  lanes:1|2|4,handles:number,attempts:number,completed:number,empty:number,failures:number,timeouts:number,
  cancelled:number,rejected:number,incomplete:number,inlineCompleted:number,parallelCompleted:number,
  hashBarriers:number,statBarriers:number,files:number,bytes:number,perLane:Totals[],
  peakReserved:number,peakQueue:number,poolStarts:number,poolRestarts:number,totalMs:number,
  maxMs:number,queueMs:number,listMs:number,hashMs:number,statMs:number,processCpuMicros:number,peakRssBytes:number
}

export function archiveError(error:unknown) {
  const message=error instanceof Error?error.message:''
  if(['archive_budget','archive_timeout','archive_cancelled','archive_saturated','archive_unavailable'].includes(message))
    return message
  const code=(error as NodeJS.ErrnoException|null)?.code
  if(code && ['EMFILE','ENFILE','EAGAIN','ENOMEM','EBUSY','ENOSPC','EIO','ETIMEDOUT','ERR_WORKER_INIT_FAILED',
    'ERR_WORKER_OUT_OF_MEMORY','ERR_WORKER_NOT_RUNNING'].includes(code)) return 'archive_unavailable'
  return 'corrupt'
}

export function archiveStats(lanes:ArchiveStats['lanes'],handles:number):ArchiveStats {
  return {lanes,handles,attempts:0,completed:0,empty:0,failures:0,timeouts:0,cancelled:0,rejected:0,
    incomplete:0,inlineCompleted:0,parallelCompleted:0,hashBarriers:0,statBarriers:0,
    files:0,bytes:0,perLane:Array.from({length:lanes},()=>({files:0,bytes:0})),
    peakReserved:0,peakQueue:0,poolStarts:0,poolRestarts:0,totalMs:0,maxMs:0,
    queueMs:0,listMs:0,hashMs:0,statMs:0,processCpuMicros:0,peakRssBytes:0}
}

// Process CPU during overlapping requests may overlap too. Never add this
// diagnostic counter to the external observer or provider charge totals.
export function beginScan(stats:ArchiveStats,options:ArchiveOptions) {
  const startPerfMs=performance.now(),startUTC=Date.now()
  const ordinal=++stats.attempts
  stats.incomplete++
  const cpu=options.archiveDiagnostics||options.onArchiveScan?process.cpuUsage():undefined
  if(cpu) stats.peakRssBytes=Math.max(stats.peakRssBytes,process.memoryUsage.rss())
  const work:Totals[]=stats.perLane.map(()=>({files:0,bytes:0}))
  let phase=startPerfMs
  function mark(key:'queueMs'|'listMs'|'hashMs'|'statMs') {
    const now=performance.now()
    stats[key]+=now-phase
    phase=now
    if(key==='hashMs') stats.hashBarriers++
    if(key==='statMs') stats.statBarriers++
  }
  function finish(ok:boolean,error?:unknown) {
    const endPerfMs=performance.now(),endUTC=Date.now(),elapsedMs=endPerfMs-startPerfMs
    if(cpu) {
      const {user,system}=process.cpuUsage(cpu)
      stats.processCpuMicros+=user+system
      stats.peakRssBytes=Math.max(stats.peakRssBytes,process.memoryUsage.rss())
    }
    let files=0,bytes=0
    stats.incomplete--
    stats.totalMs+=elapsedMs
    stats.maxMs=Math.max(stats.maxMs,elapsedMs)
    if(ok) {
      stats.completed++
      if(stats.lanes===1) stats.inlineCompleted++
      else stats.parallelCompleted++
      for(const [i,part] of work.entries()) {
        files+=part.files
        bytes+=part.bytes
        stats.perLane[i].files+=part.files
        stats.perLane[i].bytes+=part.bytes
      }
      stats.files+=files
      stats.bytes+=bytes
      if(!files) stats.empty++
    } else {
      stats.failures++
      switch(archiveError(error)) {
        case 'archive_timeout':stats.timeouts++;break
        case 'archive_cancelled':stats.cancelled++;break
        case 'archive_saturated':stats.rejected++;break
      }
    }
    options.onArchiveScan?.({ordinal,startUTC,endUTC,startPerfMs,endPerfMs,elapsedMs,files,bytes,ok,perLane:ok?work:work.map(()=>({files:0,bytes:0}))})
  }
  return {stats,work,mark,finish,startPerfMs}
}
export type Scan=ReturnType<typeof beginScan>
