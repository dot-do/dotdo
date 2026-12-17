// The existing account helper invokes Wrangler synchronously twice. Keep
// those waits inside the measured wall clock but off the scheduling thread.
import {fork,type ChildProcess} from 'node:child_process'
import {createHash} from 'node:crypto'
import type {Session} from './cloud.ts'

const tag='preview-account-session-v1'
const accountSHA256='8646c1593d4c9231e9c550befb9fd152b955ea1ca153c63fb08a8e7ddb62ceff'
const failure=()=>new Error('Semantics.dev session unavailable')

function validate(value:unknown,expected:string):Session {
  const v=value as Partial<Session>|null
  if(typeof v?.account!=='string' || !/^[a-f0-9]{32}$/.test(v.account) ||
     createHash('sha256').update(v.account).digest('hex')!==expected ||
     typeof v.token!=='string' || !v.token || /[\r\n]/.test(v.token)) throw failure()
  return {account:v.account,token:v.token}
}

if(process.send && process.argv[2]===tag && import.meta.main) {
  try {
    const source=new URL('../../../poc/mutation-parquet/transport/pipeline-session.mjs',import.meta.url)
    const raw=await (await import(source.href)).session()
    process.send(validate(raw,accountSHA256))
  } catch {
    // Do not send provider output, account names, tokens or cause chains.
    process.exitCode=1
  } finally {process.disconnect?.()}
}

// Fork a private group so synchronous descendants can be stopped with the helper.
// Exported only for isolated offline child process tests. The public session
// constructor below fixes both the module URL and expected fingerprint.
export function startHelper(source:URL,args:string[],env:NodeJS.ProcessEnv):ChildProcess {
  if(process.platform==='win32')throw failure()
  return fork(source,args,{env,execArgv:[],silent:true,detached:true})
}

export async function receiveSession(worker:ChildProcess,expected:string,timeoutMs:number):Promise<Session> {
  worker.stdin?.end()
  worker.stdout?.resume()
  worker.stderr?.resume()
  let timer:NodeJS.Timeout|undefined
  try {
    return await new Promise<Session>((resolve,reject)=>{
      let result:Session|undefined
      const stop=()=>reject(failure())
      timer=setTimeout(stop,timeoutMs)
      worker.on('error',stop)
      worker.on('messageerror',stop)
      worker.on('message',value=>{
        if(result) return stop()
        try { result=validate(value,expected) } catch { stop() }
      })
      worker.once('close',code=>{
        if(code!==0 || !result) return stop()
        resolve(result)
      })
    })
  } finally {
    clearTimeout(timer)
    // Only address the fresh POSIX process group while its leader is live.
    if (worker.exitCode===null && worker.signalCode===null && worker.pid && worker.pid>1) {
      try { process.kill(-worker.pid,'SIGKILL') }
      catch { worker.kill('SIGKILL') }
    }
  }
}

export async function session():Promise<Session> {
  try {
    const env={...process.env}
    for(const key of Object.keys(env)) {
      if(/^(R2_|BASIN_|CF_|CLOUDFLARE_|AWS_|SEMANTICS_|NODE_OPTIONS$)/.test(key))delete env[key]
    }
    const worker=startHelper(new URL(import.meta.url),[tag],env)
    // Original helper uses two 30s command limits. Never retry an auth call
    // here. The controller still verifies the original account and grant.
    return await receiveSession(worker,accountSHA256,65000)
  } catch { throw failure() }
}
