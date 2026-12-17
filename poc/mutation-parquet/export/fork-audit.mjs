// Offline receipt audit. Failing timestamp reads remain failures even if the fork worked.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const report = JSON.parse(await readFile(process.argv[2]))
const {cuts, verified, branch, calls, cleanup}=report
assert(cuts.a+15000<=Date.parse(cuts.timestamp)&&Date.parse(cuts.timestamp)+3000<=cuts.b)
assert(calls.length<=18)
for(const label of ['bookmarkA','bookmarkB']){
  const ok=calls.find(call=>call.label===label&&call.status===200&&call.sameBookmark&&call.sameContent)
  assert(ok && ok.bytes>0 && ok.walBytes>0)
  assert.equal(verified[label].rows,3)
  assert.match(verified[label].sha256,/^[0-9a-f]{64}$/)
}
assert.notEqual(verified.bookmarkA.sha256,verified.bookmarkB.sha256)
assert.equal(branch.from,'bookmarkA')
assert(branch.separateObject&&branch.sourceUnchanged)
assert.equal(branch.source,verified.bookmarkB.sha256)
assert.equal(branch.before,verified.bookmarkA.sha256)
assert.notEqual(branch.after,branch.before)
assert.notEqual(branch.after,branch.source)
assert(cleanup.workerAbsent&&cleanup.classesAbsent&&cleanup.unauthorizedStatus===403)
const time=calls.filter(r=>r.label==='timestamp')
assert(time.length>0)
if(verified.timestamp){
  assert(time.some(row=>row.sameContent&&row.status===200))
  assert.equal(verified.timestamp.sha256,branch.before)
  assert.equal(report.ok,true)
}else{
  assert(time.every(row=>!row.sameContent))
  assert.equal(report.ok,false)
}
console.log({bookmarkA:true,bookmarkB:true,timestamp:!!verified.timestamp,statuses:time.map(r=>r.status),fork:true,cleanup:true})
