// Private version graph on the same R2-compatible bucket as the projection.
// A tree is an immutable base pin or one Parquet overlay on its predecessor.
// Only refs move. The application authorizes access before calling this API.
import { encode, putSegment } from '../projector.mjs'
import { select } from '../reader.mjs'
import { digest, check } from '../shared.mjs'

const order = (a,b) => (a<b ? -1 : a>b ? 1 : 0)
const valid = x => typeof x==='string' && x.length>0 && x.length<=2048 && x.isWellFormed() && !x.includes('\0')
const hash = x => typeof x==='string' && /^[a-f0-9]{64}$/.test(x)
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
  check(valid(type) && data && typeof data==='object' && !Array.isArray(data) &&
    typeof content==='string' && Array.isArray(rels),'invalid document')
  const edges = rels.map(({verb,ref})=>{
    check(valid(verb)&&valid(ref),'invalid edge')
    return {verb,ref}
  }).sort((a,b)=>order(pair(a),pair(b)))
  check(new Set(edges.map(pair)).size===edges.length,'duplicate edge')
  return {type,data:canonical(data),content,rels:edges}
}

export class History {
  constructor(app,ns) {
    check(valid(ns),'invalid namespace')
    this.ns=ns
    this.app=app
    this.files=app.files
  }
  async key(branch) {
    check(valid(branch),'invalid branch')
    return 'history/refs/'+await digest(JSON.stringify([this.ns,branch]))
  }
  async store(kind,body) {
    const payload=JSON.stringify({version:1,ns:this.ns,...body})
    const id=await digest(payload)
    await this.files.put('history/'+kind+'/'+id,payload,{onlyIf:{etagDoesNotMatch:'*'}})
    return id
  }
  async load(kind,id) {
    check(hash(id),'invalid history id')
    const file=await this.files.get('history/'+kind+'/'+id)
    check(file,'missing '+kind)
    const payload=await file.text()
    check(await digest(payload)===id,'history integrity')
    const value=JSON.parse(payload)
    check(value.version===1 && value.ns===this.ns,'wrong history scope')
    return value
  }
  async ref(branch,expected) {
    const entry=await this.files.get(await this.key(branch))
    check(entry,'unknown branch')
    const ref=await entry.json()
    check(ref.ns===this.ns && ref.branch===branch && hash(ref.commit),'wrong ref')
    if(expected!==undefined)check(expected===ref.commit,'stale branch')
    return {...ref,etag:entry.etag}
  }
  async advance(branch,kind,commit,previous) {
    const onlyIf=previous ? {etagMatches:previous.etag} : {etagDoesNotMatch:'*'}
    const body=JSON.stringify({version:1,ns:this.ns,branch,kind,commit})
    const put=await this.files.put(await this.key(branch),body,{onlyIf})
    check(put,previous?'stale branch':'branch exists')
    return commit
  }
  async record(branch) {
    const {commit}=await this.ref(branch)
    const {tree,parents}=await this.load('commits',commit)
    return {version:1,ns:this.ns,branch,commit,parents,tree}
  }
  async capture(branch='main') {
    const base=await this.app.pin(this.ns,branch)
    check(base.ns===this.ns && base.branch===branch && base.streams.length &&
      base.streams.every(s=>s.received===s.high),'incomplete base')
    const tree=await this.store('trees',{base})
    const commit=await this.store('commits',{parents:[],tree})
    return this.advance(branch,'branch',commit)
  }
  async fork(branch,from,{variant=false}={}) {
    const origin=await this.load('commits',from)
    check(!origin.variant || variant,'explicit variant promotion required')
    return this.advance(branch,variant?'variant':'branch',from)
  }
  async state(commit,id) {
    if(id!==undefined)check(valid(id),'invalid key')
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
      const {rows}=await select(pin,async (part,start,length)=>{
        const o=await this.files.get(part.name,{onlyIf:{etagMatches:part.etag},range:{offset:start,length}})
        check(o && o.etag===part.etag && typeof o.arrayBuffer==='function','missing or changed overlay')
        return o.arrayBuffer()
      },{ns:this.ns,branch:'overlay',table:'docs',includeDeleted:true,where:id===undefined?{}:{id}})
      for(const r of rows)if(!winners.has(r.id))winners.set(r.id,r.deleted?null:JSON.parse(r.body))
      if(id!==undefined && winners.has(id))return winners
      tree=prior
    }
    throw Error('compact before reading more overlays')
  }
  async get(commit,id) {
    return (await this.state(commit,id)).get(id)??null
  }
  async backlinks(commit,ref,verb) {
    check(valid(ref),'invalid target')
    const ids=[]
    for(const [id,doc] of await this.state(commit)) {
      if(doc?.rels.some(e=>e.ref===ref && (verb===undefined || verb===e.verb)))ids.push(id)
    }
    return ids.sort()
  }
  async edit(branch,expected,changes) {
    check(hash(expected) && changes.length>0,'expected a base and edits')
    const ref=await this.ref(branch,expected)
    return this.publish(ref,[expected],changes)
  }
  async publish(ref,parents,changes) {
    const previous=await this.load('commits',ref.commit)
    let tree=previous.tree
    if(changes.length) {
      const current=await this.load('trees',tree)
      const depth=(current.depth??0)+1
      check(depth<=64,'compact before writing more overlays')
      check(changes.length<=16384 && new Set(changes.map(c=>c.id)).size===changes.length,'duplicate edit or too many edits')
      const rows=changes.map(({id,value})=>{
        check(valid(id),'invalid id')
        return {id,deleted:value===null?1:0,body:value===null?'':JSON.stringify(document(value))}
      }).sort((a,b)=>order(a.id,b.id))
      const bytes=encode(rows)
      check(bytes.byteLength<4<<20,'edit too large')
      const delta=await putSegment(this.files,bytes,rows.length)
      tree=await this.store('trees',{prior:tree,delta,depth})
    }
    const commit=await this.store('commits',{parents,tree,variant:ref.kind==='variant'})
    return this.advance(ref.branch,ref.kind,commit,ref)
  }
  async history(head) {
    const seen=new Map()
    const queue=[head]
    while(queue.length) {
      const id=queue.pop()
      if(seen.has(id))continue
      check(seen.size<256,'history budget')
      const {parents}=await this.load('commits',id)
      seen.set(id,parents)
      queue.push(...parents)
    }
    return seen
  }
  async merge(branch,expected,source,{promote=false,resolutions=[]}={}) {
    check(hash(expected) && hash(source.commit),'pin both sides')
    const destination=await this.ref(branch,expected)
    const incoming=await this.ref(source.branch,source.commit)
    check(incoming.kind!=='variant'||promote,'explicit variant promotion required')
    const [ours,theirs]=await Promise.all([this.history(expected),this.history(source.commit)])
    if(ours.has(source.commit))return {commit:expected,conflicts:[]}
    const shared=[...ours.keys()].filter(id=>theirs.has(id))
    const ancestors=new Set(shared.flatMap(id=>ours.get(id)))
    const bases=shared.filter(id=>!ancestors.has(id))
    check(bases.length===1,'ambiguous or unrelated merge base')
    const [base,left,right]=await Promise.all([bases[0],expected,source.commit].map(x=>this.state(x)))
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
    return {base:bases[0],conflicts,commit:await this.publish(destination,[expected,source.commit],changes)}
  }
}
