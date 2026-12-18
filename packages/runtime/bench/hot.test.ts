import assert from 'node:assert/strict'
import {test} from 'node:test'
import {hotScreen} from './hot.ts'

test('host, striped and shared reverse cuts preserve all authorized winners and the historical fallback',
  {timeout:55_000},async()=>{
    const {results}=await hotScreen(4)
    assert.equal(results.length,6)
    for (const load of ['hot','sparse']) {
      const [host,striped,shared]=results.filter(r=>r.load===load)
      assert.deepEqual([host.layout,striped.layout,shared.layout],['host','striped','shared'])
      assert.deepEqual(host.samples.map(s=>s.links),load==='hot'?[8,4,6,4]:[2,0,2,0])
      assert.equal(shared.commits,host.commits)
      assert(shared.reverse.putAttempts<host.reverse.putAttempts)
      assert(shared.reverse.putBytes<host.reverse.putBytes)
      for (const [i,sample] of shared.samples.entries()) {
        if (sample.stage==='historical') {
          assert(sample.pending>0)
          assert.equal(sample.group.reads,host.samples[i].group.reads)
        } else {
          assert(sample.group.reads<host.samples[i].group.reads)
          assert.equal(sample.pending>0,sample.stage==='lag')
        }
      }
    }
  })
