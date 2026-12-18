// Verify the every-eligible-v1 HTTP trace against a closed hosted window.
// The outer checks bind the sidecar and database hashes, the warmup pin,
// all owner status replies, the source history and the six query proofs.
import {createHash} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {isDeepStrictEqual as equal} from 'node:util'
import type {Result} from '../bench/sustained.ts'

export interface WireCall {
  ordinal:number
  op:'advance'|'sync'
  bodySha256:string
  sent:number
  sentUTC:number
  received:number
  receivedUTC:number
  attempts:number
  kind:'ok'|'interruption'|'sink-lag'|'error'
  pinSha256?:string
  meterSha256?:string
}

const scope={tenant:'synthetic',env:'preview',ns:'window.bench.example',branch:'main',variant:'control'}
const digest=(text:string)=>createHash('sha256').update(text).digest('hex')
const natural=(n:number)=>Number.isSafeInteger(n) && n>=0
const hex=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)
function check(ok:unknown,code:string):asserts ok {
  if(!ok) throw Error('cadence_'+code)
}

type CadenceReport=Pick<Result,'variant'|'seconds'|'startedAt'|'pass'|'exact'|'offerMs'|'cuts'> & {
  interrupted:number|null
  recovered:number|null
  revision:Record<string,string>
  fixed:Pick<Result['fixed'],'version'|'clock'|'compactEvery'|'deferredReverseEvery'|'intervalMs'|'offerSeconds'|'maxCalls'> & {format:string}
  meters:Pick<Result['meters'],'polls'|'waits'|'repairAttempts'|'missedTicks'>
  http:Record<string,number>
}

export function auditCadence(db:DatabaseSync,report:CadenceReport,calls:unknown) {
  const {revision,variant,seconds,startedAt,fixed:f,meters:m,http}=report
  check(revision?.cadence==='every-eligible-v1' && (variant==='compact'||variant==='control') &&
    report.exact===true && f.format==='pipeline' && f.version===3 && f.clock==='utc-endpoints-v1' &&
    f.compactEvery===4 && f.deferredReverseEvery===3 && f.intervalMs===15000 &&
    (seconds===120 || seconds===3600) && seconds===f.offerSeconds,'profile')
  check(Array.isArray(calls) && calls.length===m.polls && calls.length>0 && calls.length<=f.maxCalls,'count')
  const trace:WireCall[]=calls
  const wall=Date.parse(startedAt)
  const anchors=db.prepare('SELECT mono,utc FROM samples ORDER BY rowid').all()
  check(anchors.length && anchors[0].mono===wall && anchors[0].utc===wall,'anchor')
  let cursor=0
  // The epoch origins may differ by a few milliseconds. Compare local offsets
  // near each send and reply, never UTC directly against the startup epoch.
  function offset(at:number) {
    while(cursor+1<anchors.length && Number(anchors[cursor+1].mono)<=at) cursor++
    const a=anchors[cursor],b=anchors[cursor+1]
    const nearest=b && Number(b.mono)-at<at-Number(a.mono)?b:a
    return Number(nearest.utc)-Number(nearest.mono)
  }
  let lastReply=wall,lastUTC=wall,polls=0,attempts=0,bytes=0,managedPolls=0
  function verify(op:WireCall['op'],options:object,kind:WireCall['kind'],from:number,to:number,
    meter?:string,pin?:unknown) {
    const call=trace[polls]
    check(call && call.ordinal===polls && call.op===op && call.kind===kind,'call')
    const body=JSON.stringify({scope,options,meter:true})
    check(call.bodySha256===digest(body),'body')
    check(natural(call.attempts) && call.attempts>=1 && call.attempts<=3,'attempts')
    const {sent,received,sentUTC,receivedUTC}=call
    check(Number.isFinite(sent) && Number.isFinite(received) && natural(sentUTC) && natural(receivedUTC) &&
      sent>=from-3 && sent>=lastReply && sent<=received && received<=to+3 &&
      sentUTC>=lastUTC && receivedUTC>=sentUTC &&
      Math.abs(sentUTC-sent-offset(sent))<=10 && Math.abs(receivedUTC-received-offset(received))<=10 &&
      Math.abs((receivedUTC-sentUTC)-(received-sent))<=10,'clock')
    if(kind==='ok') {
      check(meter && call.meterSha256===digest(meter),'meter')
      check(hex(call.pinSha256) && (pin===undefined || call.pinSha256===digest(JSON.stringify(pin))),'pin')
    } else check(call.meterSha256===undefined && call.pinSha256===undefined,'error_reply')
    lastReply=received
    lastUTC=receivedUTC
    bytes+=Buffer.byteLength(body)*call.attempts
    attempts+=call.attempts
    polls++
  }

  let offer:number|undefined,meter:{at:number,value:string}|undefined
  let fault:number|null=null,recovered:number|null=null,ackedAtFault=0
  let config=false,draining=false,final=false,lastAt=wall
  let cuts=0,waits=0,repairs=0,advances=0,lastAdvance=0
  const events=db.prepare("SELECT at,kind,value FROM events WHERE kind!='result' ORDER BY rowid")
  for(const row of events.iterate()) {
    const {kind}=row,at=Number(row.at),value=String(row.value),data=JSON.parse(value)
    check(!final && at>=lastAt,'event_order')
    if(kind==='configuration') {
      check(!config && equal(data.scope,scope) && equal(data.revision,revision) &&
        data.variant===variant && equal(data.fixed,f),'configuration')
      config=true
    } else if(kind==='projection') {
      check(config && !meter && data.complete===true,'projection')
      if(!polls) verify('sync',{compact:false,reverse:true,repair:false},'ok',wall,at,value)
      else meter={at,value}
    } else if(kind==='offer') {
      check(polls===1 && !meter && offer===undefined && data.start>=lastAt && data.start<=at,'offer')
      offer=data.start
    } else {
      check(offer!==undefined && (kind==='cut' || kind==='interruption' || kind==='sink-lag') &&
        Number.isFinite(data.began) && data.began>=lastAt && data.began<=at,'event')
      const drain=kind!=='interruption' && data.final
      check(typeof drain==='boolean' && (!draining || drain),'phase')
      draining=drain
      const inject=!drain && fault===null && data.began>=offer+seconds*500
      const repairing=fault!==null && recovered===null
      const compact=drain || inject || repairing || (cuts+1)%4===0
      const reverse=compact || (cuts+1)%3!==0
      const repair=drain || repairing
      // Object order is material here. connect().advance() sets the repair
      // default first. measureSync() sends the original options in order.
      const joint=variant==='compact' && !drain && !inject
      const options=drain ? {compact,reverse,repair,failBeforeHead:false} :
        {repair,compact,reverse,failBeforeHead:inject,...(joint && {managed:true})}
      const op=drain?'sync':'advance'
      if(!drain) {advances++;lastAdvance=data.began}
      if(joint) managedPolls++
      if(repair) repairs++
      if(kind==='cut') {
        check(!inject && meter && meter.at>=data.began && meter.at<=data.published &&
          compact===data.compact && reverse===data.reverse && repairing===data.repairing && data.target,'cut')
        verify(op,options,'ok',data.began,meter.at,meter.value,data.target)
        if(repairing && !drain && data.delta>0 && data.accepted>ackedAtFault) recovered=data.observed
        cuts++
        final=drain
        meter=undefined
      } else {
        check(!meter,'unexpected_projection')
        if(kind==='interruption') {
          check(inject && Number.isFinite(report.interrupted) &&
            report.interrupted!>=data.began && report.interrupted!<=at,'fault')
          fault=report.interrupted!
          const count=db.prepare('SELECT count(*) n FROM arrivals WHERE received<=?').get(report.interrupted)
          ackedAtFault=Number(count!.n)
          verify(op,options,kind,data.began,report.interrupted!)
        } else {
          waits++
          verify(op,options,kind,data.began,at)
        }
      }
    }
    if(kind!=='projection' || polls===1 && !meter) lastAt=at
  }
  check(final && !meter && fault===report.interrupted && recovered===report.recovered &&
    polls===calls.length && cuts===report.cuts && waits===m.waits && repairs===m.repairAttempts,'events')
  // A successful interrupted trial always runs an extra ordinary advance
  // after stopping offers. The last nominal timer may or may not also fire.
  if(report.pass) check(fault!==null && recovered!==null && offer!==undefined &&
    lastAdvance>=offer+report.offerMs && natural(m.missedTicks) &&
    advances+m.missedTicks>=Math.ceil(seconds*1000/f.intervalMs),'last_advance')
  check(managedPolls===http.managedPolls && natural(http.retries) && natural(http.mutationRetries) &&
    attempts-polls<=http.retries-http.mutationRetries &&
    http.requests-http.retries>=polls && http.bytes>=bytes,'http')
  return {managedPolls,polls,attempts}
}
