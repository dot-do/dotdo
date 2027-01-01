// Private version graph on the same R2-compatible bucket as the projection.
// A tree is an immutable base pin or one Parquet overlay on its predecessor.
// Only refs move. The application authorizes access before calling this API.
import { encode, putSegment } from '../projector.mjs'
import { ranges, select } from '../reader.mjs'
import { digest, check, MAX_ROWS, publishHead } from '../shared.mjs'
import { isDigest, isLabel, pointer } from './snapshot.mjs'

const order = (a,b) => (a<b ? -1 : a>b ? 1 : 0)
const equal = (x,y) => JSON.stringify(x)===JSON.stringify(y)
const pair = e=>JSON.stringify([e.verb,e.ref])
// Field order is not an edit. Arrays inside the document retain their order.
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v==='object') {
    check([Object.prototype,null].includes(Object.getPrototypeOf(v)), 'expected JSON data')
    return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])]))
  }
  check(v===null || typeof v==='boolean' || typeof v==='string' || Number.isFinite(v),'expected JSON data')
  return v
}
function document({type,data,content='',rels=[]}) {
  check(isLabel(type) && data && typeof data==='object' && !Array.isArray(data) &&
    typeof content==='string' && Array.isArray(rels),'invalid document')
  const edges = rels.map(({verb,ref})=>{
    check(isLabel(verb)&&isLabel(ref),'invalid edge')
    return {verb,ref}
  }).sort((a,b)=>order(pair(a),pair(b)))
  check(new Set(edges.map(pair)).size===edges.length,'duplicate edge')
  return {type,data:canonical(data),content,rels:edges}
}

export class History {
  constructor(app,ns) {
    check(isLabel(ns),'invalid namespace')
    this.ns=ns
    this.app=app
    this.files=app.files
  }
  async key(branch) {
    check(isLabel(branch),'invalid branch')
    return 'history/refs/'+await digest(JSON.stringify([this.ns,branch]))
  }
  async store(kind,body) {
    const payload=JSON.stringify({version:1,ns:this.ns,...body})
    const id=await digest(payload)
    await this.files.put('history/'+kind+'/'+id,payload,{onlyIf:{etagDoesNotMatch:'*'}})
    return id
  }
  async load(kind,id) {
    check(isDigest(id),'invalid history id')
    const file=await this.files.get('history/'+kind+'/'+id)
    check(file,'missing '+kind)
    const payload=await file.text()
    check(await digest(payload)===id,'history integrity')
    const value=JSON.parse(payload)
    check(value.version===1 && value.ns===this.ns,'wrong history scope')
    return value
  }
  async #head(branch,expected) {
    const entry=await this.files.get(await this.key(branch))
    check(entry,'unknown branch')
    const ref=await entry.json()
    check(ref?.version===1 && ref.ns===this.ns && ref.branch===branch &&
      (ref.kind==='branch' || ref.kind==='variant') && isDigest(ref.commit),'wrong ref')
    if(expected!==undefined)check(expected===ref.commit,'stale branch')
    const {tree,parents,variant}=await this.load('commits',ref.commit)
    // New variants can share a normal commit. A variant commit can never
    // become a normal branch by changing only its mutable ref.
    check(!variant || ref.kind==='variant','wrong ref')
    return {ref:{...ref,etag:entry.etag},tree,parents}
  }
  async ref(branch,expected) {
    return (await this.#head(branch,expected)).ref
  }
  async #advance(branch,kind,commit,previous) {
    const ref = { version: 1, ns: this.ns, branch, kind, commit }
    await publishHead(this.files, await this.key(branch), previous, ref, previous ? 'stale branch' : 'branch exists')
    return commit
  }
  async record(branch) {
    const {ref:{commit},tree,parents}=await this.#head(branch)
    return pointer({version:1,ns:this.ns,branch,commit,parents,tree})
  }
  async capture(branch='main') {
    const base=await this.app.pin(this.ns,branch)
    check(base.ns===this.ns && base.branch===branch && base.streams.length &&
      base.streams.every(s=>s.received===s.high),'incomplete base')
    const tree=await this.store('trees',{base})
    const commit=await this.store('commits',{parents:[],tree})
    return this.#advance(branch,'branch',commit)
  }
  async fork(branch,from,{variant=false}={}) {
    check(typeof variant==='boolean','invalid variant flag')
    const origin=await this.load('commits',from)
    check(!origin.variant || variant,'explicit variant promotion required')
    return this.#advance(branch,variant?'variant':'branch',from)
  }
  async state(commit,id) {
    if(id!==undefined)check(isLabel(id),'invalid key')
    let {tree}=await this.load('commits',commit)
    const winners=new Map()
    for(let depth=0;depth<=64;depth++) {
      const {base,delta,prior}=await this.load('trees',tree)
      if(base) {
        const query={ns:this.ns,branch:base.branch,snapshot:base,where:id===undefined?{}:{id}}
        const [{rows:docs},{rows:edges}]=await Promise.all([
          this.app.read({...query,table:'docs'}),
          this.app.read({...query,table:'rels',where:{...query.where,dir:'out'}})
        ])
        const adjacency=new Map()
        for(const {id,verb,ref} of edges) {
          if(!adjacency.has(id))adjacency.set(id,[])
          adjacency.get(id).push({verb,ref})
        }
        for(const d of docs)if(!winners.has(d.id))winners.set(d.id,document({
          type:d.type,content:d.content,data:JSON.parse(d.data),rels:adjacency.get(d.id)
        }))
        return winners
      }
      const pin={ns:this.ns,branch:'overlay',buckets:1,docs:{0:delta}}
      const {rows}=await select(pin,ranges(this.files,'missing or changed overlay'),{
        ns:this.ns,branch:'overlay',table:'docs',includeDeleted:true,where:id===undefined?{}:{id}
      })
      for(const r of rows)if(!winners.has(r.id))winners.set(r.id,r.deleted?null:JSON.parse(r.body))
      if(id!==undefined && winners.has(id))return winners
      tree=prior
    }
    throw Error('compact before reading more overlays')
  }
  async get(commit,id) {
    check(id!==undefined,'invalid key')
    return (await this.state(commit,id)).get(id)??null
  }
  async backlinks(commit,ref,verb) {
    check(isLabel(ref),'invalid target')
    const ids=[]
    for(const [id,doc] of await this.state(commit)) {
      if(doc?.rels.some(e=>e.ref===ref && (verb===undefined || verb===e.verb)))ids.push(id)
    }
    return ids.sort()
  }
  async edit(branch,expected,changes) {
    check(isDigest(expected) && changes.length>0,'expected a base and edits')
    const head=await this.#head(branch,expected)
    return this.#publish(head,[expected],changes)
  }
  async #publish({ref,tree},parents,changes) {
    if(changes.length) {
      const current=await this.load('trees',tree)
      const depth=(current.depth??0)+1
      check(depth<=64,'compact before writing more overlays')
      check(changes.length<=MAX_ROWS && new Set(changes.map(c=>c.id)).size===changes.length,'duplicate edit or too many edits')
      const rows=changes.map(({id,value})=>{
        check(isLabel(id),'invalid id')
        return {id,deleted:value===null?1:0,body:value===null?'':JSON.stringify(document(value))}
      }).sort((a,b)=>order(a.id,b.id))
      const bytes=encode(rows)
      check(bytes.byteLength<4<<20,'edit too large')
      const delta=await putSegment(this.files,bytes,rows.length)
      tree=await this.store('trees',{prior:tree,delta,depth})
    }
    const commit=await this.store('commits',{parents,tree,variant:ref.kind==='variant'})
    return this.#advance(ref.branch,ref.kind,commit,ref)
  }
  async history(head,known) {
    const seen=new Map()
    const queue=[head]
    while(queue.length) {
      const id=queue.pop()
      if(seen.has(id))continue
      check(seen.size<256,'history budget')
      const parents=known?.get(id) ?? (await this.load('commits',id)).parents
      seen.set(id,parents)
      queue.push(...parents)
    }
    return seen
  }
  async merge(branch,expected,{branch:from,commit},{promote=false,resolutions=[]}={}) {
    check(isDigest(expected) && isDigest(commit),'pin both sides')
    const [destination,incoming]=await Promise.all([this.#head(branch,expected),this.#head(from,commit)])
    check(incoming.ref.kind!=='variant'||promote===true,'explicit variant promotion required')
    const known=new Map([[expected,destination.parents],[commit,incoming.parents]])
    const ours=await this.history(expected,known)
    if(ours.has(commit))return {commit:expected,conflicts:[]}
    const theirs=await this.history(commit,new Map([...ours,...known]))
    const shared=[...ours.keys()].filter(id=>theirs.has(id))
    const ancestors=new Set(shared.flatMap(id=>ours.get(id)))
    const bases=shared.filter(id=>!ancestors.has(id))
    check(bases.length===1,'ambiguous or unrelated merge base')
    const current=this.state(expected)
    const [base,left,right]=await Promise.all([
      bases[0]===expected ? current : this.state(bases[0]), current, this.state(commit)
    ])
    const conflicts=[],changes=[]
    const decisions=new Map(resolutions.map(x=>[x.id,x.value]))
    check(decisions.size===resolutions.length,'duplicate resolution')
    for(const id of new Set([...base.keys(),...left.keys(),...right.keys()])) {
      const before=base.get(id)??null, a=left.get(id)??null, b=right.get(id)??null
      if(equal(a,b)||equal(b,before))continue
      if(equal(a,before))changes.push({id,value:b})
      else if(decisions.has(id)){
        changes.push({id,value:decisions.get(id)})
        decisions.delete(id)
      } else conflicts.push({id,before,ours:a,theirs:b})
    }
    check(decisions.size===0,'invalid resolution')
    if(conflicts.length)return {base:bases[0],conflicts}
    return {base:bases[0],conflicts,commit:await this.#publish(destination,[expected,commit],changes)}
  }
}
