import {sha256, scopeKey, validateScope, type Scope} from 'digital-objects/durable-contract'

// Check compatibility at build time, while keeping consumer declarations
// independent of Worker globals.
const placementHints = ['wnam','enam','sam','weur','eeur','apac','apac-ne','apac-se','oc','afr','me'] as const satisfies readonly DurableObjectLocationHint[]

// Miniflare checks JSON bindings against closed object types. Keep every field
// of the upstream scope and make the binding structurally JSON-compatible.
type BoundScope = Pick<Scope, keyof Scope>
export type Space = BoundScope & {
  owners: string[]
  order: 'strict' | 'vector'
  placement?: typeof placementHints[number]
}
export type Principal = {
  hash: string
  actor: string
  session: string
  // Complete per-namespace grants. Never derive membership from available files.
  scopes: BoundScope[]
  write: boolean
  operate: boolean
}
export type TelemetryMode = 'ring' | 'packed' | 'table'
export type Definition = {
  projectors?: 1|4|16
  shards?: 1|16
  parallelReads?:1|4|8
  overlap?:boolean
  batch?:boolean
  transport?:'full'|'direct'|'sealed'|'journal'
  intake?: 'scan' | 'checkpoint'
  telemetryMode?: TelemetryMode
  spaces: Space[]
  principals: Principal[]
  expires: number
}

export function identity(s: Scope): Scope {
  const {tenant,env,ns,branch,variant} = s
  return {tenant,env,ns,branch,variant}
}
function label(value:unknown) {
  return typeof value==='string' && value.length>0 && value.length<=4096 && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)
}

// Definitions arrive via JSON and Worker bindings, without TypeScript checks.
export function validPrincipal(p:Principal) {
  return !!p && typeof p.hash==='string' && /^[a-f0-9]{64}$/.test(p.hash) &&
    label(p.actor) && label(p.session) && typeof p.write==='boolean' &&
    typeof p.operate==='boolean' && Array.isArray(p.scopes) && p.scopes.length>0
}

export function validateDefinition(d: Definition) {
  if (d.shards!==undefined && (![1,16].includes(d.shards) || (d.shards===1 && d.projectors!==1)))
    throw Error('invalid_shards')
  if (d.overlap!==undefined && typeof d.overlap!=='boolean') throw Error('invalid_overlap')
  if (d.batch!==undefined && typeof d.batch!=='boolean') throw Error('invalid_batch')
  if (d.parallelReads!==undefined && ![1,4,8].includes(d.parallelReads)) throw Error('invalid_read_width')
  if (d.transport!==undefined && !['full','direct','sealed','journal'].includes(d.transport)) throw Error('invalid_transport')
  if (d.transport && d.transport!=='full' && d.transport!=='journal' && d.intake==='checkpoint') throw Error('invalid_checkpoint_transport')
  if (d.projectors!==undefined && ![1,4,16].includes(d.projectors)) throw Error('invalid_projectors')
  if (d.intake!==undefined && !['scan','checkpoint'].includes(d.intake)) throw Error('invalid_intake')
  if (d.telemetryMode!==undefined && !['ring','packed','table'].includes(d.telemetryMode)) throw Error('invalid_telemetry_mode')
  const spaces = new Set<string>()
  for (const space of d.spaces) {
    validateScope(space)
    if (space.placement !== undefined && !placementHints.includes(space.placement)) throw Error('invalid_placement')
    if (spaces.has(scopeKey(space)) || !['strict','vector'].includes(space.order) ||
        !Array.isArray(space.owners) || !space.owners.length || space.owners.length > 100 ||
        space.owners.some(o => !label(o) || o.length>128) ||
        new Set(space.owners).size !== space.owners.length ||
        (space.order === 'strict' && space.owners.length !== 1)) throw Error('invalid_roster')
    spaces.add(scopeKey(space))
  }
  if (!d.principals.length || new Set(d.principals.map(p=>p.hash)).size !== d.principals.length ||
      !Number.isSafeInteger(d.expires)) throw Error('invalid_definition')
  for (const p of d.principals) {
    if (!validPrincipal(p) ||
        p.scopes.some(s => !spaces.has(scopeKey(s)))) throw Error('invalid_grant')
  }
  return d
}
export function writer(space: Space, type: string, id: string): string {
  // The roster and its order are frozen in the registry before accepting writes.
  return space.owners[parseInt(sha256(JSON.stringify([type,id])).slice(0,8),16) % space.owners.length]
}
export function allowed(def: Definition, who: Principal, scope: Scope): Space {
  const space = def.spaces.find(s=>scopeKey(s)===scopeKey(scope))
  if (!space || !who.scopes.some(s=>scopeKey(s)===scopeKey(scope))) throw Error('forbidden')
  return space
}
