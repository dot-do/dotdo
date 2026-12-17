// Synthetic rows only. No route accepts SQL or caller-supplied Object IDs.
import { DurableObject } from 'cloudflare:workers'

export class Probe extends DurableObject {
  async change(step, rows) {
    const storage=this.ctx.storage, db=storage.sql
    this.ctx.storage.transactionSync(()=>{
      if(step==='a'||step==='fork'){
        db.exec('CREATE TABLE history (id INTEGER PRIMARY KEY, value TEXT NOT NULL)')
        const initial=step==='a'?[1,2,3].map(i=>[i,crypto.randomUUID()]):rows
        if(initial.length!==3||!initial.every(([id,v],i)=>id===i+1&&/^[0-9a-f-]{36}$/.test(v)))throw Error('bad data')
        for(const [id,value] of initial)db.exec('INSERT INTO history VALUES (?,?)',id,value)
      }else if(step==='b'){
        db.exec("UPDATE history SET value='original-b' WHERE id=1")
        db.exec('DELETE FROM history WHERE id=2')
        db.exec("INSERT INTO history VALUES (4,'insert-b')")
      }else if(step==='edit') db.exec("UPDATE history SET value='branch-c' WHERE id=2")
      else throw Error('invalid transition')
    })
    await storage.sync()
    const bookmark=await storage.getCurrentBookmark()
    return {snapshot:this.read(),bookmark,at:Date.now()}
  }
  read() {
    return this.ctx.storage.sql.exec('SELECT id,value FROM history ORDER BY id').toArray().map(({id,value})=>[id,value])
  }
}
export default { async fetch(req,env) {
  const [,step,payload]=new URL(req.url).pathname.split('/')
  if(!['a','b','fork','edit','verify'].includes(step))return new Response(null,{status:404})
  const source=env.PROBES.getByName('source'),branch=env.PROBES.getByName('branch')
  if(step==='verify')return Response.json({source:await source.read(),branch:await branch.read()})
  const main=step==='a'||step==='b'
  const rows=step==='fork'?JSON.parse(String.fromCharCode(...payload.match(/../g).map(x=>parseInt(x,16)))):undefined
  const changed=await (main?source:branch).change(step,rows)
  return Response.json({id:env.PROBES.idFromName(main?'source':'branch').toString(),...changed})
} }
