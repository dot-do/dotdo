// The deployment path is intentionally opt-in. Importing this module does not
// contact Cloudflare, inspect credentials or modify local state.
import { createHash, randomBytes } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { validateDefinition, type Definition } from '../src/definition.ts'
import { credentials, session } from './access.ts'
import { controllerPlan, validHourlyCalls } from './limits.ts'
import { bundleWorker } from '../src/local.ts'

export interface InboxObject { key:string, etag:string, size:number, last_modified:string }
export interface Preview {
  url:string
  name:string
  receipt:string
  list():Promise<InboxObject[]>
  read(key:string):Promise<Buffer>
  readSegment(sha:string):Promise<Buffer>
  inject(payload:string):Promise<string>
  removeFault(key:string):Promise<void>
  quarantine(key:string):Promise<()=>Promise<void>>
  start():Promise<void>
  stop():Promise<void>
}

export type Session = {account:string,token:string}
export type Pair = {access_key_id:string,secret_access_key:string}
type Kind = 'streams'|'sinks'|'pipelines'|'queue'|'dlq'|'worker'|'bucket'
interface State {
  profile?:'endurance'
  hourlyCalls?:number[]
  purge?:{count:number,bytes:number,remaining:string,pending?:{page:string[],tail:string}}
  account:'Semantics.dev'
  seed:string
  started:string
  verified?:string
  expires:number
  requests:number
  blockedUntil?:number
  bytesRead:number
  counts:Record<string,number>
  namespaces?:string[]
  created:Partial<Record<Kind,{name:string,id?:string,created?:string}>>
  cleanup:Partial<Record<Kind|'notifications'|'classes'|'consumer'|'cron',boolean>>
  events:string[]
  failures:string[]
}

const host = 'https://api.cloudflare.com/client/v4'
const digest = (data:string|Buffer) => createHash('sha256').update(data).digest('hex')
const hexID = /^[a-f0-9]{32}$/
const inbox = /^inbox\/[a-z0-9-]+\.json(?:\.gz)?$/i
const maxObjects=12_000
function ownedObject(key:string) {
  return typeof key==='string' && key.length<=1024 && (inbox.test(key) ||
    /^(direct|segments)\/[a-f0-9]{64}\.ndjson$/.test(key) ||
    /^(docs|rels|reverse)\/[a-f0-9]{64}\.parquet$/.test(key) ||
    /^(heads|reverse\/heads|commits|audit|recovery)\/[a-f0-9]{64}\.json$/.test(key))
}
const now = () => new Date().toISOString()
function guard(ok:unknown,message:string):asserts ok { if (!ok) throw Error(message) }

const receiptPath = (seed:string) => join(tmpdir(),'dotdo-preview-'+seed+'.json')
const pipeline = '/pipelines/v1/'
type Resource = {id:string,name:string,status?:string,http?:{enabled:boolean},config?:{bucket:string,path:string}}
type WorkerSettings = {bindings?:{name:string,type:string,text?:string}[]}
type Queue = {queue_id:string,queue_name:string}
type Consumer = {consumer_id:string,script_name?:string,script?:string,type:string}
function queueId(value:string) {
  if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value))
    return value.replaceAll('-','').toLowerCase()
  guard(hexID.test(value),'invalid queue identity')
  return value
}
type Notice = {queueId:string,queueName:string,rules:{ruleId:string,prefix:string,description:string}[]}
type Namespace = {script:string,use_sqlite:boolean,id:string}
type Bucket = {name:string,creation_date?:string}
type Reply<T> = {success:boolean,result:T,result_info?:{total_count?:number,cursor?:string,is_truncated?:boolean,delimited?:string[]},errors?:{code:number}[]}

class AccountUnavailable extends Error {}
export function cooldown(value:string|null,now=Date.now()) {
  const ms=value && /^\d+$/.test(value) ? Number(value)*1000 : Date.parse(value??'')-now
  return Number.isSafeInteger(ms) && ms>0 ? ms+1000 : 301_000
}

async function retry<T>(job:()=>Promise<T>, attempts=5) {
  for (let i=1;;i++) {
    try { return await job() }
    catch (error) {
      if (error instanceof AccountUnavailable || i >= attempts) throw error
      await delay(Math.min(5000,750*2**(i-1)))
    }
  }
}

// Only the two wrappers below can construct a controller. Every resource name
// is derived from the same 96-bit random pilot ID, including during recovery.
class Trial {
  readonly auth:Session
  readonly state:State
  readonly receipt:string
  readonly name:string
  readonly script:string
  readonly bucket:string
  readonly account:string
  private get endurance() { return this.state.profile==='endurance' }
  private get plan() { return controllerPlan(this.state.hourlyCalls ? 3600 : 120) }
  private writes=Promise.resolve()
  private cleaning = false
  private refreshed = false
  private stopped = false
  private waited = false
  private faults = new Map<string,string>()
  private quarantined = false
  private canceled = false
  constructor(auth:Session,state:State) {
    guard(state.account === 'Semantics.dev' && /^[a-f0-9]{24}$/.test(state.seed),'invalid preview inventory')
    guard(state.profile===undefined || state.profile==='endurance','unknown preview profile')
    if (state.hourlyCalls!==undefined) {
      const started=Date.parse(state.started)
      const count=state.counts.beforeCleanup??state.requests
      guard(state.profile==='endurance' && state.expires-started>=3600_000 &&
        count<=state.requests && validHourlyCalls(state.hourlyCalls,count,started,state.expires-1),
        'invalid hourly controller receipt')
    }
    if (state.profile==='endurance') {
      const plan=controllerPlan(state.hourlyCalls?3600:120)
      guard(Number.isSafeInteger(state.requests) && state.requests>=0 && state.requests<=plan.total &&
        Number.isSafeInteger(state.expires) && state.expires-Date.parse(state.started)<=73*60_000,
        'invalid endurance receipt')
    }
    this.auth = auth
    this.state = state
    this.receipt = receiptPath(state.seed)
    this.name = 'dotdo-trial-'+state.seed
    this.bucket = '/r2/buckets/'+this.name
    this.script = '/workers/scripts/'+this.name
    this.account = host+'/accounts/'+auth.account
    for (const [kind,record] of Object.entries(state.created)) {
      guard(record.name === this.resource(kind as Kind) && (!record.id || hexID.test(record.id)),'invalid owned resource')
    }
  }
  resource(kind:Kind) {
    if (kind === 'bucket' || kind === 'worker') return this.name
    if (kind === 'queue' || kind === 'dlq') return this.name+'-'+kind
    return 'dd_'+this.state.seed+'_'+kind
  }
  async save(event:string, fresh=false) {
    if (event) this.state.events.push(now()+' '+event)
    if (!this.endurance) return this.persist(fresh)
    // A controller crash cannot reset the cleanup budget. Serialize snapshots
    // so concurrent reads cannot overwrite a later count with an older one.
    this.writes=this.writes.then(()=>this.persist(fresh))
    return this.writes
  }
  private async persist(fresh:boolean) {
    const path = fresh ? this.receipt : this.receipt+'.'+randomBytes(5).toString('hex')
    await writeFile(path,JSON.stringify(this.state,null,2)+'\n',{flag:'wx',mode:0o600,flush:true})
    if (!fresh) await rename(path,this.receipt)
  }
  check() {
    guard(!this.canceled && Date.now()<this.state.expires,'preview expired or cancelled')
  }
  cancel() { this.canceled = true }
  async request(path:string,method='GET',payload?:unknown):Promise<Response> {
    if (!this.cleaning) this.check()
    if (this.stopped) throw new AccountUnavailable('controller suspended')
    const wait=(this.state.blockedUntil??0)-Date.now()
    if (wait>0) {
      if (!this.cleaning || this.waited || wait>302000) throw new AccountUnavailable('controller cooling down')
      this.waited=true
      await delay(wait+1)
    }
    if (this.endurance) {
      guard(this.state.requests<(this.cleaning?this.plan.total:this.plan.requests),'controller request limit')
      const {hourlyCalls,started,expires}=this.state
      if (hourlyCalls && !this.cleaning) {
        const next=Date.now()
        guard(validHourlyCalls([...hourlyCalls,next],this.state.requests+1,Date.parse(started),expires-1),
          'controller five-minute limit or clock regression')
        hourlyCalls.push(next)
      }
      this.state.requests++
      await this.save('')
      if (!this.cleaning) this.check()
    } else guard(++this.state.requests <= (this.cleaning ? 1400 : 500),'controller request limit')
    const headers:Record<string,string> = {authorization:'Bearer '+this.auth.token}
    let body:BodyInit|undefined
    if (payload instanceof FormData) body=payload
    else if (Buffer.isBuffer(payload)) {
      body = new Uint8Array(payload)
      headers['content-type'] = 'application/octet-stream'
      headers['if-none-match'] = '*'
    } else if (payload !== undefined) {
      headers['content-type']='application/json'
      body = JSON.stringify(payload)
    }
    let reply:Response
    try {
      reply=await fetch(this.account+path,{method,headers,body,redirect:'error',signal:AbortSignal.timeout(20000)})
    } catch { throw Error(method+' '+path.split('/')[1]+' request failed') }
    if (reply.status===429) {
      const until=Date.now()+cooldown(reply.headers.get('retry-after'))
      this.state.blockedUntil=Math.max(this.state.blockedUntil??0,until)
      await reply.body?.cancel()
      await this.save('control plane HTTP 429')
      if (this.cleaning && !this.waited && method==='GET') return this.request(path)
      throw new AccountUnavailable('controller HTTP 429')
    }
    if (reply.status===401) {
      await reply.body?.cancel()
      this.stopped=true
      if (this.refreshed) throw new AccountUnavailable('controller HTTP 401 after refresh')
      this.refreshed=true
      await this.save('control plane HTTP 401')
      const began=performance.now()
      const fresh=await session()
      guard(fresh.account===this.auth.account,'unexpected controller account')
      await this.save('control plane session refreshed in '+Math.round(performance.now()-began)+' ms')
      this.auth.token=fresh.token
      this.stopped=false
      // Reconcile from inventory instead of reissuing a write with unclear outcome.
      if (method==='GET') return this.request(path)
      throw new AccountUnavailable('controller HTTP 401 during write')
    }
    return reply
  }
  async api<T>(path:string,method='GET',payload?:unknown,absent?:number):Promise<T> {
    const r = await this.request(path,method,payload)
    const data = await r.json().catch(()=>null) as Reply<T>|null
    const code = Number(data?.errors?.[0]?.code) || 0
    if (absent && r.status===404 && code===absent) return null as T
    if (r.status===204 && method==='DELETE') return null as T
    if (!r.ok || !data?.success || (this.endurance && (data.success!==true || data.errors?.length)))
      throw Error(method+' '+path.split('/')[1]+' HTTP '+r.status+' code '+code)
    if (data.result_info?.total_count != null && Array.isArray(data.result))
      guard(data.result_info.total_count === data.result.length,'partial resource inventory')
    return data.result
  }
  objects(prefix='') {
    if (this.endurance) return this.pages(prefix)
    return this.api<InboxObject[]>(this.bucket+'/objects?per_page=1000&prefix='+encodeURIComponent(prefix))
      .then(items => {
        guard(Array.isArray(items) && items.length < 1000 && items.every(x=>x.key.startsWith(prefix)),'incomplete object inventory')
        return items
      })
  }
  async read(key:string) {
    guard(inbox.test(key) || /^segments\/[a-f0-9]{64}\.ndjson$/.test(key),'invalid sink object')
    const r = await this.request(this.bucket+'/objects/'+key)
    guard(r.ok,'sink bytes unavailable')
    const reader=r.body?.getReader()
    guard(reader,'missing sink body')
    const chunks:Buffer[]=[]
    let length=0
    try {
      for (;;) {
        const {done,value}=await reader.read()
        if (done) break
        length+=value.byteLength
        this.state.bytesRead+=value.byteLength
        guard(length<=8<<20 && this.state.bytesRead<=64<<20,'sink byte limit')
        chunks.push(Buffer.from(value))
      }
      return Buffer.concat(chunks,length)
    } finally {
      await reader.cancel().catch(()=>{})
    }
  }
  async put(key:string,bytes:Buffer) {
    guard(inbox.test(key) && bytes.length<=8<<20,'invalid fault payload')
    guard(!(await this.objects('inbox/')).some(o=>o.key===key),'occupied fault key')
    const reply = await this.request(this.bucket+'/objects/'+key,'PUT',bytes)
    await reply.body?.cancel()
    guard(reply.ok && (await this.read(key)).equals(bytes),'failed to verify fault bytes')
  }
  async inject(payload:string) {
    guard(!this.endurance,'faults disabled in endurance')
    this.check()
    const key = 'inbox/fault-'+randomBytes(12).toString('hex')+'.json'
    const bytes = Buffer.from(payload)
    guard(bytes.length <= 65536 && this.faults.size < 3,'injection limit')
    await this.put(key,bytes)
    this.faults.set(key,digest(bytes))
    await this.save('injected '+key)
    return key
  }
  async removeFault(key:string) {
    guard(!this.endurance,'faults disabled in endurance')
    this.check()
    guard(this.faults.has(key) && digest(await this.read(key)) === this.faults.get(key),'unknown or modified fault')
    await this.api(this.bucket+'/objects/'+key,'DELETE')
    this.faults.delete(key)
    await this.save('removed '+key)
  }
  async quarantine(key:string) {
    guard(!this.endurance,'faults disabled in endurance')
    this.check()
    guard(!this.quarantined && inbox.test(key) && key.endsWith('.gz') && !this.faults.has(key),'quarantine limit')
    this.quarantined = true
    const locate = async () => (await this.objects('inbox/')).find(o=>o.key===key)
    const meta = await locate()
    guard(meta?.etag && meta.size <= 8<<20,'unknown sink file')
    const bytes = await this.read(key)
    guard(bytes.length===meta.size && (await locate())?.etag===meta.etag,'sink file changed')
    await this.save('quarantine '+key+' '+digest(bytes))
    await this.api(this.bucket+'/objects/'+key,'DELETE')
    guard(!await locate(),'quarantine failed')
    return async () => {
      this.check()
      await this.put(key,bytes)
      await this.save('restored '+key)
    }
  }
  queues() { return this.api<Queue[]>('/queues?per_page=100') }
  entries(kind:string) { return this.api<Resource[]>(pipeline+kind+'?per_page=100') }
  async namespaces() {
    const list = await this.api<Namespace[]>('/workers/durable_objects/namespaces?per_page=1000')
    return list.filter(item => item.script === this.name)
  }
  settings() { return this.api<WorkerSettings|null>(this.script+'/settings','GET',undefined,10007) }
  bucketInfo() { return this.api<Bucket|null>(this.bucket,'GET',undefined,10006) }
  async preflight() {
    const {subdomain} = await this.api<{subdomain:string}>('/workers/subdomain')
    guard(/^[a-z0-9-]+$/.test(subdomain) && !await this.settings() && !await this.bucketInfo() &&
      !(await this.namespaces()).length,'name collision or unsupported account')
    const queues = await this.queues()
    this.state.counts.queues = queues.length
    guard(queues.every(q => q.queue_name!==this.resource('queue') && q.queue_name!==this.resource('dlq')),'queue collision')
    for (const kind of ['streams','sinks','pipelines'] as const) {
      const entries = await this.entries(kind)
      this.state.counts[kind] = entries.length
      guard(entries.length<20 && entries.every(e=>e.name!==this.resource(kind)),'no isolated Pipelines capacity')
    }
    await this.save('verified isolated names')
    return 'https://'+this.name+'.'+subdomain+'.workers.dev'
  }
  async intent(kind:Kind) {
    const name = this.resource(kind)
    this.state.created[kind] = {name}
    await this.save('creating '+kind)
    return name
  }
  async created(kind:Kind,id?:string,created?:string) {
    if (id !== undefined) guard(hexID.test(id),'unexpected '+kind+' identifier')
    this.state.created[kind] = {name:this.resource(kind),id,created}
    await this.save('created '+kind)
  }
  async configureStream(credentials:Pair) {
    const create = async (kind:'streams'|'sinks'|'pipelines',config:object) => {
      const name = await this.intent(kind)
      const item = await this.api<Resource>(pipeline+kind,'POST',{name,...config})
      guard(item.name===name && hexID.test(item.id),'invalid '+kind+' response')
      await this.created(kind,item.id)
      return item
    }
    const stream = await create('streams',{http:{enabled:false,authentication:true},
      schema:{fields:[{name:'payload',type:'string',required:true}]}})
    guard(stream.http?.enabled===false,'stream is not private')
    const sink = await create('sinks',{type:'r2',format:{type:'json',compression:'gzip'},
      config:{account_id:this.auth.account,bucket:this.name,credentials,path:'inbox',
        rolling_policy:{file_size_bytes:104857600,interval_seconds:10}}})
    guard(sink.config?.bucket===this.name && sink.config?.path==='inbox','unexpected sink scope')
    const pipe = await create('pipelines',{sql:'INSERT INTO '+sink.name+' SELECT * FROM '+stream.name})
    await retry(async()=>{
      const state = await this.api<Resource>(pipeline+'pipelines/'+pipe.id)
      guard(state.status==='running','pipeline not running')
    },10)
    return stream.id
  }
  async configureQueue() {
    for (const kind of ['dlq','queue'] as const) {
      const name = await this.intent(kind)
      const q = await this.api<Queue>('/queues','POST',{queue_name:name})
      guard(q.queue_name===name && hexID.test(q.queue_id),'unexpected queue')
      await this.created(kind,q.queue_id)
    }
    const path = this.noticePath()
    await this.api(path,'PUT',{rules:[{prefix:'inbox/',actions:['PutObject','CompleteMultipartUpload'],
      description:this.name}]})
    await retry(async()=>{
      const note = await this.api<Notice>(path)
      guard(queueId(note.queueId)===this.state.created.queue?.id && note.queueName===this.resource('queue') && note.rules.length===1 &&
        note.rules[0].prefix==='inbox/' && note.rules[0].description===this.name,'unverified notification filter')
    })
    await this.save('inbox notification verified')
  }
  noticePath() {
    const queue = this.state.created.queue?.id
    guard(queue && hexID.test(queue),'queue missing')
    return '/event_notifications/r2/'+this.name+'/configuration/queues/'+queue
  }
  async verifyWorker() {
    const details = await this.settings()
    if (!details) return false
    guard(details.bindings?.some(b=>b.name==='TRIAL_ID' && b.type==='plain_text' && b.text===this.name),
      'worker ownership changed')
    if (this.endurance && this.cleaning && this.state.namespaces) {
      const ids=(await this.namespaces()).map(c=>c.id).sort()
      guard(JSON.stringify(ids)===JSON.stringify(this.state.namespaces),'worker namespace identity mismatch')
    }
    return true
  }
  async upload(definition:Definition,source:string,stream:string,url:string) {
    const metadata = {
      main_module:'index.mjs',compatibility_date:'2026-07-14',compatibility_flags:['nodejs_compat'],
      limits:{cpu_ms:this.endurance ? 1000 : 10000},observability:{enabled:false},
      migrations:{new_tag:'v1',steps:[{new_sqlite_classes:['Owner','Registry',...(definition.projectors?['Projector']:[])]}]},
      bindings:[
        {name:'INDEX',type:'r2_bucket',bucket_name:this.name},
        {name:'STREAM',type:'pipelines',stream},
        {name:'OWNERS',type:'durable_object_namespace',class_name:'Owner'},
        {name:'REGISTRY',type:'durable_object_namespace',class_name:'Registry'},
        ...(definition.projectors ? [{name:'PROJECTORS',type:'durable_object_namespace',class_name:'Projector'}] : []),
        {name:'DEFINITION',type:'json',json:definition},
        {name:'FAULT_TEST',type:'plain_text',text:'preview'},
        {name:'COLO_URL',type:'plain_text',text:'https://workers.cloudflare.com/cf.json'},
        {name:'TRIAL_ID',type:'plain_text',text:this.name},
      ],
    }
    const upload = new FormData()
    upload.set('metadata',JSON.stringify(metadata))
    upload.set('index.mjs',new Blob([source],{type:'application/javascript+module'}),'index.mjs')
    guard(!await this.settings(),'worker name occupied')
    await this.intent('worker')
    await this.api(this.script,'PUT',upload)
    await this.created('worker')
    await retry(async()=>{
      guard(await this.verifyWorker(),'worker absent')
      const classes = await this.namespaces()
      guard(classes.length===(definition.projectors?3:2) && classes.every(c=>c.use_sqlite && hexID.test(c.id)),'unexpected SQLite namespaces')
      this.state.namespaces=classes.map(c=>c.id).sort()
      await this.save('verified '+classes.length+' private SQLite namespaces')
    })
    await this.api(this.script+'/subdomain','POST',{enabled:true,previews_enabled:false})
    await retry(async()=>{
      this.check()
      this.state.counts.anonymousRequests = (this.state.counts.anonymousRequests ?? 0)+1
      const res = await fetch(url+'/v1/query',{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
        headers:{'content-type':'application/json'},body:'{}'})
      guard(res.status===403 && await res.text()==='forbidden','unexpected anonymous response')
    },12)
    await this.save('authenticated preview reachable, anonymous 403, bundle '+digest(source))
  }
  async start() {
    this.check()
    const queue = this.state.created.queue?.id
    guard(queue && hexID.test(queue) && await this.verifyWorker(),'unverified consumer destination')
    const path = '/queues/'+queue+'/consumers'
    const list = await this.api<Consumer[]>(path)
    guard(list.length===0,'consumer already present')
    await this.api(path,'POST',{type:'worker',script_name:this.name,dead_letter_queue:this.resource('dlq'),
      settings:{batch_size:10,max_concurrency:1,max_wait_time_ms:1000,max_retries:2,retry_delay:5}})
    this.state.cleanup.consumer = false
    await this.save('attached consumer and dead-letter queue')
    await this.api(this.script+'/schedules','PUT',[{cron:'* * * * *'}])
    this.state.cleanup.cron = false
    await this.save('scheduled periodic reconciliation')
  }
  async stop() {
    const {worker,queue} = this.state.created
    if (worker && !this.state.cleanup.worker && await this.verifyWorker()) {
      await this.api(this.script+'/schedules','PUT',[])
      this.state.cleanup.cron = true
    }
    if (queue?.id && !this.state.cleanup.queue) {
      const current = await this.findQueue('queue')
      if (current) {
        const path = '/queues/'+current.queue_id+'/consumers'
        const consumers = await this.api<Consumer[]>(path)
        const owned=(c:Consumer)=>c.type==='worker' && (c.script ?? c.script_name)===this.name &&
          (!c.script_name || c.script_name===this.name) && hexID.test(c.consumer_id)
        const removed=new Set(consumers.map(c=>c.consumer_id))
        guard(removed.size===consumers.length && consumers.every(owned),'unrelated consumer')
        for (const id of removed) await this.api(path+'/'+id,'DELETE')
        // A successful detach can remain briefly visible. Only poll the
        // exact deleted identities, never delete a new attachment here.
        for (let retry=0;;retry++) {
          const listed=await this.api<Consumer[]>(path)
          if (!listed.length) break
          guard(listed.every(c=>owned(c) && removed.has(c.consumer_id)),'unrelated consumer')
          guard(retry<4,'attached consumer remains')
          await delay(250*2**retry)
        }
      }
      this.state.cleanup.consumer = true
    }
    await this.save('stopped consumer')
  }
  async setup(definition:Definition,source:string,pair:Pair):Promise<Preview> {
    const url = await this.preflight()
    await this.intent('bucket')
    const b = await this.api<Bucket>('/r2/buckets','POST',{name:this.name,storage_class:'Standard'})
    guard(b.name===this.name,'unexpected bucket response')
    await this.created('bucket',undefined,b.creation_date)
    if (this.endurance) guard(await this.sameBucket(),'missing endurance bucket')
    const managed = await this.api<{enabled:boolean}>(this.bucket+'/domains/managed')
    const custom = await this.api<{domains:unknown[]}>(this.bucket+'/domains/custom')
    guard(managed.enabled===false && custom.domains.length===0 && !(await this.objects()).length,'bucket is not empty and private')
    const stream = await this.configureStream(pair)
    await this.configureQueue()
    await this.upload(definition,source,stream,url)
    return {url,name:this.name,receipt:this.receipt,
      list:()=>this.objects('inbox/'),read:key=>this.read(key),
      readSegment:sha=>{guard(/^[a-f0-9]{64}$/.test(sha),'invalid segment');return this.read('segments/'+sha+'.ndjson')},
      inject:data=>this.inject(data),removeFault:key=>this.removeFault(key),
      quarantine:key=>this.quarantine(key),start:()=>this.start(),stop:()=>this.stop()}
  }
  async findQueue(kind:'queue'|'dlq') {
    const resource = this.state.created[kind]!
    const row = (await this.queues()).find(q=>q.queue_name===resource.name || q.queue_id===resource.id)
    if (row) guard(row.queue_name===resource.name && hexID.test(row.queue_id) &&
      ((!this.endurance && !resource.id) || row.queue_id===resource.id),'queue identity mismatch')
    return row
  }
  async findPipe(kind:'pipelines'|'streams'|'sinks') {
    const resource = this.state.created[kind]!
    const row = (await this.entries(kind)).find(r=>r.name===resource.name || r.id===resource.id)
    if (row) guard(row.name===resource.name && hexID.test(row.id) &&
      ((!this.endurance && !resource.id) || row.id===resource.id),'pipeline identity mismatch')
    return row
  }
  // Only for the isolated endurance profile. Discover the complete bucket
  // before authorizing any object removal, including after an interrupted run.
  // https://developers.cloudflare.com/api/r2/objects/methods/list/
  private async pages(prefix='') {
    const files:InboxObject[]=[]
    const keys=new Set<string>(), cursors=new Set<string>()
    let cursor:string|undefined, page=0
    do {
      const query=new URLSearchParams({per_page:'1000'})
      if (prefix) query.set('prefix',prefix)
      if (cursor) query.set('cursor',cursor)
      const reply=await this.request(this.bucket+'/objects?'+query)
      const body=await reply.json().catch(()=>null) as Reply<InboxObject[]>|null
      guard(reply.ok && body?.success===true && !body.errors?.length && Array.isArray(body.result) &&
        body.result.length<=1000,'incomplete object inventory')
      const info=body.result_info
      const items=body.result
      await this.save('inventory page '+(++page)+' count '+items.length+' '+(prefix?'inbox':'bucket'))
      guard(info===undefined || (info && typeof info==='object' && !Array.isArray(info) &&
        (info.delimited==null || (Array.isArray(info.delimited) && !info.delimited.length)) &&
        (info.cursor==null || typeof info.cursor==='string') &&
        (info.is_truncated===undefined || typeof info.is_truncated==='boolean')),'invalid inventory pagination')
      guard(files.length+items.length<=maxObjects,'endurance object limit')
      for (const item of items) {
        guard(ownedObject(item?.key) && item.key.startsWith(prefix) && !keys.has(item.key) &&
          Number.isSafeInteger(item.size) && item.size>=0 && typeof item.etag==='string' && item.etag.length,
          'unexpected object inventory')
        keys.add(item.key)
        files.push(item)
      }
      cursor=info?.cursor
      if (cursor) {
        guard(typeof cursor==='string' && cursor.length<=8192 && !cursors.has(cursor) &&
          info?.is_truncated!==false && items.length>0,'invalid inventory cursor')
        cursors.add(cursor)
      } else {
        guard(info?.is_truncated!==true && (items.length<1000 || info?.is_truncated===false) &&
          (info?.total_count==null || info.total_count===files.length),'incomplete object inventory')
      }
    } while (cursor)
    if (this.state.hourlyCalls && prefix==='inbox/') {
      guard(files.length<=this.plan.rolls,'sink roll limit')
      this.state.counts.peakRolls=Math.max(this.state.counts.peakRolls??0,files.length)
    }
    return files
  }

  private async sameBucket() {
    const remote=await this.bucketInfo()
    if (!remote) return false
    const created=this.state.created.bucket?.created
    guard(remote.name===this.name && created && Number.isFinite(Date.parse(created)) &&
      remote.creation_date===created,'bucket identity mismatch')
    return true
  }

  private async verifyIdle() {
    const {created,cleanup}=this.state
    guard((!created.worker || (cleanup.worker && cleanup.classes && cleanup.consumer)) &&
      (!created.queue?.id || cleanup.notifications) &&
      !await this.settings() && !(await this.namespaces()).length,'active bucket worker')
    for (const kind of ['pipelines','streams','sinks'] as const) {
      guard((!created[kind] || cleanup[kind]) && (await this.entries(kind)).every(r=>
        r.name!==this.resource(kind) && r.id!==created[kind]?.id),'active pipeline resource')
    }
    const queues=await this.queues()
    for (const kind of ['queue','dlq'] as const) {
      guard((!created[kind] || cleanup[kind]) && queues.every(q=>
        q.queue_name!==this.resource(kind) && q.queue_id!==created[kind]?.id),'active queue')
    }
  }

  // A failed bulk delete can remove a subset even on HTTP 200 success:false.
  // Freeze the entire inventory by digest. On restart only the pending page
  // may have lost members. No new or changed object can be admitted.
  // https://developers.cloudflare.com/api/r2/objects/methods/bulk-delete/
  private async purge() {
    const state=this.state
    await this.verifyIdle()
    if (!await this.sameBucket()) {
      guard(!state.purge || state.purge.remaining===digest('[]'),'bucket disappeared before verification')
      return
    }
    const files=(await this.pages()).sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0)
    const ids=files.map(o=>digest(JSON.stringify([o.key,o.etag,o.size,o.last_modified])))
    const hash=(list:string[])=>digest(JSON.stringify(list))
    const bytes=(items:InboxObject[])=>items.reduce((sum,o)=>sum+o.size,0)
    const remainingBytes=bytes(files)
    guard(Number.isSafeInteger(remainingBytes),'invalid inventory bytes')
    const proof=state.purge??={count:files.length,bytes:remainingBytes,remaining:hash(ids)}
    if (proof.pending) {
      const attempted=new Set(proof.pending.page)
      const tail=ids.filter(id=>!attempted.has(id))
      guard(attempted.size===proof.pending.page.length && attempted.size>0 && attempted.size<=500 &&
        hash(tail)===proof.pending.tail && hash([...proof.pending.page,...tail])===proof.remaining,'inventory changed during cleanup')
      state.counts.objectsReconciled=(state.counts.objectsReconciled??0)+proof.count-files.length-state.counts.objectsDeleted
      proof.remaining=hash(ids)
      delete proof.pending
    }
    guard(proof.remaining===hash(ids) && Number.isSafeInteger(proof.count) && proof.count<=maxObjects &&
      proof.count>=files.length && Number.isSafeInteger(proof.bytes) && proof.bytes>=remainingBytes,
      'inventory changed during cleanup')
    state.counts.objectsDeleted=proof.count-files.length
    state.counts.objectBytes=proof.bytes-remainingBytes
    await this.save('verified inventory '+files.length+' bytes '+remainingBytes+' absent '+state.counts.objectsDeleted)
    for (let offset=0;offset<files.length;offset+=500) {
      const page=files.slice(offset,offset+500)
      const keys=page.map(item=>item.key)
      guard(keys.length>0 && keys.length<=500 && keys.every(ownedObject),'unsafe deletion page')
      guard(await this.sameBucket(),'bucket disappeared')
      proof.pending={page:ids.slice(offset,offset+500),tail:hash(ids.slice(offset+500))}
      await this.save('deleting exact page '+keys.length+' bytes '+bytes(page)+' sha256 '+hash(keys))
      // Intentionally NO query string. Even prefix="" would be a prefix deletion.
      const result=await this.api<{key:string}[]>(this.bucket+'/objects','DELETE',keys)
      guard(Array.isArray(result) && result.length===keys.length &&
        hash(result.map(item=>item.key).sort())===hash(keys),'unverified deletion page')
      proof.remaining=proof.pending.tail
      delete proof.pending
      state.counts.objectsConfirmed=(state.counts.objectsConfirmed??0)+keys.length
      state.counts.objectsDeleted+=keys.length
      state.counts.objectBytes+=bytes(page)
      await this.save('confirmed exact page '+keys.length+' bytes '+bytes(page))
    }
    guard(state.counts.objectsDeleted===proof.count && state.counts.objectBytes===proof.bytes &&
      !(await this.pages()).length && await this.sameBucket(),'objects remain')
    await this.api(this.bucket,'DELETE')
    guard(!await this.bucketInfo(),'bucket remains')
  }
  async emptyBucket() {
    const remote = await this.bucketInfo()
    if (!remote) return
    const created = this.state.created.bucket?.created
    guard(remote.name===this.name && (!created || remote.creation_date===created),'bucket identity mismatch')
    const objects = await this.objects()
    guard(objects.length <= 600 && objects.every(o => inbox.test(o.key) ||
      /^(direct|segments)\/[a-f0-9]{64}\.ndjson$/.test(o.key) ||
      /^(docs|rels|reverse)\/[a-f0-9]{64}\.parquet$/.test(o.key) ||
      /^(heads|reverse\/heads|commits|audit|recovery)\/[a-f0-9]{64}\.json$/.test(o.key)),'unexpected object inventory')
    this.state.counts.objectsDeleted = (this.state.counts.objectsDeleted ?? 0)+objects.length
    this.state.counts.objectBytes = (this.state.counts.objectBytes ?? 0)+objects.reduce((n,o)=>n+Number(o.size),0)
    for (let i=0;i<objects.length;i+=4) {
      await Promise.all(objects.slice(i,i+4).map(item=>this.api(this.bucket+'/objects/'+item.key,'DELETE')))
    }
    guard(!(await this.objects()).length,'objects remain')
    await this.api(this.bucket,'DELETE')
    guard(!await this.bucketInfo(),'bucket remains')
  }
  async cleanup() {
    if (this.endurance && this.state.counts.beforeCleanup===undefined) {
      this.state.counts.beforeCleanup=this.state.requests
      await this.save('endurance cleanup starting')
    }
    this.cleaning = true
    const {created,cleanup} = this.state
    const failures:string[] = []
    const attempt = async (kind:keyof State['cleanup'], job:()=>Promise<void>) => {
      try {
        if (this.endurance && kind==='bucket') await job()
        else await retry(job)
        cleanup[kind] = true
        await this.save('verified absent '+kind)
      } catch (e) {
        // Only log sanitized API statuses. Do not persist platform response bodies.
        const msg = e instanceof Error && /^(GET|PUT|POST|DELETE) [a-z0-9_]+ HTTP \d+ code \d+$/.test(e.message) ? ' '+e.message : ''
        failures.push(kind+msg+(e instanceof AccountUnavailable?' control plane unavailable':''))
      }
    }
    if (created.worker && (!cleanup.worker || (this.endurance && !cleanup.consumer))) {
      await attempt('consumer',()=>this.stop())
    }
    if (created.queue?.id && !cleanup.notifications && !cleanup.bucket) await attempt('notifications',async()=>{
      const path = this.noticePath()
      const list = () => this.api<Notice|null>(path,'GET',undefined,11015)
      const rule = await list()
      if (rule?.rules.length) {
        guard(queueId(rule.queueId)===created.queue!.id && rule.queueName===this.resource('queue') && rule.rules.every(r=>r.prefix==='inbox/' &&
          r.description===this.name && !!r.ruleId),'unrelated notification')
        await this.api(path,'DELETE',{ruleIds:rule.rules.map(r=>r.ruleId)})
        guard(!(await list())?.rules.length,'notification remains')
      }
    })
    if (created.worker && !cleanup.worker) await attempt('worker',async()=>{
      if (await this.verifyWorker()) await this.api(this.script,'DELETE')
      guard(!await this.settings(),'worker remains')
    })
    if (created.worker && !cleanup.classes) await attempt('classes',async()=>{
      guard(!(await this.namespaces()).length,'worker namespaces remain')
    })
    for (const kind of ['pipelines','streams','sinks'] as const) {
      if (!created[kind] || cleanup[kind]) continue
      await attempt(kind,async()=>{
        const current = await this.findPipe(kind)
        if (current) await this.api(pipeline+kind+'/'+current.id,'DELETE')
        guard(!await this.findPipe(kind),'pipeline resource remains')
      })
    }
    for (const kind of ['queue','dlq'] as const) {
      if (!created[kind] || cleanup[kind]) continue
      await attempt(kind,async()=>{
        const current = await this.findQueue(kind)
        if (current) await this.api('/queues/'+current.queue_id,'DELETE')
        guard(!await this.findQueue(kind),'queue remains')
      })
    }
    if (created.bucket && !cleanup.bucket) await attempt('bucket',async()=>{
      guard((!created.worker || cleanup.worker) && (!created.pipelines || cleanup.pipelines) &&
        (!created.sinks || cleanup.sinks),'active bucket writers')
      if (this.endurance) await this.purge()
      else await this.emptyBucket()
    })
    this.state.failures = failures
    if (!failures.length) this.state.verified = now()
    await this.save(failures.length ? 'cleanup incomplete' : 'cleanup verified')
    guard(!failures.length,'preview cleanup incomplete: '+failures.join(', ')+' receipt '+this.receipt)
  }
}

// For a multi-arm invocation every trial gets a separate account inventory,
// private resources and expiring grants, but the same in-memory Worker bundle.
const builds=new Map<boolean,Promise<string>>()
export async function withPreview<T>(definition:Definition, run:(ctx:Preview)=>Promise<T>,profile?:'endurance'|'endurance-hour'):Promise<T> {
  guard(profile===undefined || profile==='endurance' || profile==='endurance-hour','unknown preview profile')
  if (profile) definition=structuredClone(definition)
  validateDefinition(definition)
  const lifetime = definition.expires - Date.now()
  if (profile) {
    const [space]=definition.spaces
    guard(definition.spaces.length===1 && space.owners.length===1 && definition.projectors===1 &&
      space.tenant==='synthetic' && space.env==='preview' && space.ns==='window.bench.example',
      'expected isolated single-owner endurance space')
    guard(lifetime>60_000 && lifetime<=73*60_000,'expected 1–73 minute endurance authorization')
    if (profile==='endurance-hour') guard(lifetime>=3600_000,'hourly authorization too short')
  } else guard(lifetime > 60_000 && lifetime <= 30*60_000,'expected 1–30 minute preview authorization')
  const partitioned=!!definition.projectors
  if (!builds.has(partitioned)) builds.set(partitioned,bundleWorker(partitioned))
  const source = await builds.get(partitioned)!
  const auth = await session()
  const pair = await credentials(auth.account)
  const trial = new Trial(auth,{profile:profile?'endurance':undefined,
    ...(profile==='endurance-hour' && {hourlyCalls:[]}),account:'Semantics.dev',seed:randomBytes(12).toString('hex'),started:now(),
    requests:0,bytesRead:0,expires:definition.expires,counts:{},created:{},cleanup:{},events:[],failures:[]})
  await trial.save('allocated isolated preview ID',true)
  console.error('Semantics.dev preview inventory',trial.receipt)
  const cancel = () => trial.cancel()
  process.on('SIGINT',cancel)
  process.on('SIGTERM',cancel)
  try {
    const ctx = await trial.setup(definition,source,pair)
    trial.check()
    return await run(ctx)
  } finally {
    try { await trial.cleanup() }
    finally {
      process.off('SIGINT',cancel)
      process.off('SIGTERM',cancel)
    }
  }
}

export async function resumeCleanup(path:string) {
  const state = JSON.parse(await readFile(path,'utf8')) as State
  guard(receiptPath(state.seed)===path && !state.verified && state.events.length,'invalid or completed receipt')
  const trial = new Trial(await session(),state)
  await trial.save('cleanup resumed')
  await trial.cleanup()
}

if (import.meta.main) {
  guard(process.argv.length===5 && process.argv[2]==='--cleanup' && process.argv[3]==='--semantics',
    'usage: node preview/cloud.ts --cleanup --semantics <receipt>')
  await resumeCleanup(process.argv[4])
}
