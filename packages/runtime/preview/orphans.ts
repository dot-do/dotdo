// Separate, explicit operator step for an empty trial bucket blocked by
// an incomplete multipart upload. Never copy credentials into a report.
import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'
import {session,credentials} from './access.ts'

const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const empty=digest([])
type Upload={Key:string,UploadId:string,Initiated:string}
export function ownedOrphans(uploads:Upload[],start:number,end:number) {
  assert(Array.isArray(uploads)&&uploads.length<=8,'unexpected multipart count')
  const unique=new Set<string>()
  for (const {Key,UploadId,Initiated} of uploads) {
    assert(/^inbox\/[a-z0-9-]+\.json(?:\.gz)?$/i.test(Key)&&Key.length<=160,'unknown upload key')
    assert(typeof UploadId==='string' && /^[a-zA-Z0-9_+/.=-]{1,1024}$/.test(UploadId) &&
      !UploadId.startsWith('-') && !unique.has(UploadId) && !unique.has('key:'+Key),'invalid upload identity')
    unique.add(UploadId)
    unique.add('key:'+Key)
    assert(Date.parse(Initiated)>=start && Date.parse(Initiated)<=end,'unexpected upload time')
  }
  return uploads.map(({Key,UploadId,Initiated})=>({Key,UploadId,Initiated}))
    .sort((a,b)=>a.Key.localeCompare(b.Key))
}

if(import.meta.main) {
  const [account,seed,confirmation]=process.argv.slice(2)
  assert(account==='--semantics' && /^[a-f0-9]{24}$/.test(seed) &&
    (process.argv.length===4 || process.argv.length===5 && /^[a-f0-9]{64}$/.test(confirmation)),'expected --semantics <seed> [exact-digest]')
  const source=join(tmpdir(),'dotdo-preview-'+seed+'.json')
  const data=readFileSync(source,'utf8')
  const r=JSON.parse(data)
  const name='dotdo-trial-'+seed
  const created=r.created.bucket.created
  const stopped=r.events.find((s:string)=>s.endsWith(' verified absent sinks'))?.split(' ')[0]
  assert(r.account==='Semantics.dev' && r.profile==='endurance' && r.seed===seed && r.created.bucket.name===name &&
    !r.verified && !r.cleanup.bucket && r.failures.length===1 && r.failures[0]==='bucket DELETE r2 HTTP 409 code 10008' &&
    r.purge.remaining===empty && !r.purge.pending && r.counts.objectsDeleted===r.purge.count &&
    ['notifications','worker','classes','pipelines','streams','sinks','consumer','queue','dlq'].every(k=>r.cleanup[k]===true) &&
    Date.parse(created)>=Date.parse(r.started) && Date.parse(stopped)>=Date.parse(created) &&
    (!r.blockedUntil || r.blockedUntil<Date.now()),'expected exclusively owned empty bucket after failed teardown')
  const auth=await session()
  const pair=await credentials(auth.account)
  const log=join(tmpdir(),'dotdo-orphans-'+Date.now()+'.json')
  const report={receipt:digest(data),bucket:digest(name),started:new Date().toISOString(),control:0,s3:0,
    uploads:0,manifest:'',aborted:0,remaining:null as number|null}
  const save=()=>writeFileSync(log,JSON.stringify(report,null,2)+'\n',{mode:0o600,flush:true})
  const guard=async()=>{
    assert(readFileSync(source,'utf8')===data,'ownership receipt changed')
    ++report.control
    save()
    const response=await fetch('https://api.cloudflare.com/client/v4/accounts/'+auth.account+'/r2/buckets/'+name,
      {headers:{authorization:'Bearer '+auth.token},signal:AbortSignal.timeout(12000),redirect:'error'})
    assert(response.ok,'bucket lookup HTTP '+response.status)
    const remote=await response.json() as {success:boolean,result:{name:string,creation_date:string}}
    assert(remote.success && remote.result.name===name && remote.result.creation_date===created,'bucket identity changed')
  }
  const s3=(op:string,...args:string[])=>{
    assert(++report.s3<=36 && report.control<=34,'cleanup request cap')
    save()
    const p=spawnSync('/opt/homebrew/bin/aws',['--no-cli-pager','--no-paginate','--output','json','--region','auto',
      '--endpoint-url','https://'+auth.account+'.r2.cloudflarestorage.com','s3api',op,'--bucket',name,...args],
      {env:{AWS_ACCESS_KEY_ID:pair.access_key_id,AWS_SECRET_ACCESS_KEY:pair.secret_access_key,
        AWS_CONFIG_FILE:'/dev/null',AWS_SHARED_CREDENTIALS_FILE:'/dev/null',AWS_MAX_ATTEMPTS:'1',
        AWS_EC2_METADATA_DISABLED:'true',HOME:'/var/empty',LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin'},
        encoding:'utf8',timeout:20000,maxBuffer:256<<10})
    const code=p.stderr?.match(/An error occurred \(([A-Za-z0-9_]+)\)/)?.[1]??'unknown'
    assert(p.status===0,op+' failed '+code)
    return p.stdout.trim()?JSON.parse(p.stdout):{}
  }
  const list=()=>{
    const items=s3('list-objects-v2','--max-keys','1')
    assert(items.KeyCount===0 && items.IsTruncated===false && !items.Contents?.length,'unexpected objects')
    const out=s3('list-multipart-uploads','--max-uploads','9')
    assert(out.IsTruncated===false && (!out.Bucket || out.Bucket===name),'incomplete upload inventory')
    return ownedOrphans(out.Uploads??[],Date.parse(created),Date.parse(stopped))
  }
  console.log(log)
  await guard()
  const uploads=list()
  // Repeated R2 list responses for the same key and initiation instant
  // can carry different opaque IDs. Pin the unique key and timestamp
  // set, then require the exact current ID for both ListParts and Abort.
  const manifest=digest([name,created,uploads.map(({Key,Initiated})=>[digest(Key),Initiated])])
  report.manifest=manifest
  report.uploads=uploads.length
  save()
  console.log({uploads:uploads.length,manifest,fields:uploads.map(u=>[digest(u.Key),digest(u.UploadId),u.Initiated])})
  if (confirmation) {
    assert(confirmation===manifest && uploads.length>0,'inventory changed')
    const before=uploads.map(upload=>{
      const parts=s3('list-parts','--key',upload.Key,'--upload-id',upload.UploadId,'--max-parts','100')
      assert(parts.Key===upload.Key && parts.Bucket===name && parts.IsTruncated===false && Array.isArray(parts.Parts??[]),'unverified upload parts')
      return {key:digest(upload.Key),handle:digest(upload.UploadId),count:parts.Parts?.length??0}
    })
    console.log({before})
    for (const upload of uploads) {
      await guard()
      s3('abort-multipart-upload','--key',upload.Key,'--upload-id',upload.UploadId)
      ++report.aborted
      save()
    }
    await guard()
    report.remaining=list().length
    save()
    assert(report.remaining===0,'multipart uploads remain')
    console.log({aborted:report.aborted,remaining:report.remaining})
  }
}
