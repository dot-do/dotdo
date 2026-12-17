import test from 'node:test'
import assert from 'node:assert/strict'
import { canonical, frozenV1, sealVersion, verifyVersion, ZERO, type Version } from 'digital-objects/durable-contract'

import { validateDefinition } from '../src/definition.ts'

const scope = {tenant:'shop',env:'dev',ns:'prints.example/gallery',branch:'main',variant:'control'}
const data = '{ "remaining" : 0, "next" : 41, "external":18446744073709551615 }'
const fields = {...scope,gen:1,epoch:1,owner:'poster',obj:'a'.repeat(64),seq:'1',prev:ZERO,
  ts:1797519000000,actor:'clerk',session:'checkout',act:'web-8',step:1,source:'shop',
  type:'Edition',id:'last-ferry',event:'reserve',deleted:0 as const,data,content:'日本語 🖼',
  rels:[{verb:'reservedBy',ref:'order:web-8',deleted:0 as const}]}
test('deserialized principals require explicit boolean permissions and valid identities',()=>{
  const principal={hash:'0'.repeat(64),write:false,operate:false,actor:'reader',session:'one',scopes:[scope]}
  const space={...scope,order:'strict' as const,owners:['owner']}
  const definition={expires:Date.now()+10000,spaces:[space],principals:[principal]}
  assert.equal(validateDefinition(definition),definition)
  for (const key of ['write','operate','actor','session','hash']) {
    const badValues:unknown[]=[undefined,{},null,[],1]
    if (key==='write'||key==='operate') badValues.push('true','false',0)
    else badValues.push('',true,'\ud800','a\nb')
    for (const value of badValues) {
      const p={...principal,[key]:value}
      assert.throws(()=>validateDefinition(JSON.parse(JSON.stringify({...definition,principals:[p]}))),/invalid_grant/,key)
    }
  }
})

test('lossless v1 reservation, update, unlink, deletion and frozen view', () => {
  let row = sealVersion(fields)
  for (const [i,event] of ['reserve','update','unlink','delete'].entries()) {
    if (i) row = sealVersion({...fields,seq:String(i+1),prev:row.digest,event,
      rels:i===2 ? [{...fields.rels[0],deleted:1}] : [],deleted:i===3 ? 1 : 0,data:i===3 ? '' : data})
    const decoded: Version = JSON.parse(canonical(row))
    verifyVersion(decoded)
    assert.deepEqual(decoded,row)
    const frozen = frozenV1(decoded,scope)
    assert.equal(frozen.data,i===3 ? '' : data)
    assert.equal(frozen.h,row.h)
    assert.deepEqual(frozen.rels, row.rels.map(({verb,ref,deleted}) => [verb,ref,deleted]))
  }
  const high = sealVersion({...fields,seq:'18446744073709551615',prev:row.digest})
  verifyVersion(JSON.parse(JSON.stringify(high)))
  assert.throws(() => frozenV1(high,scope),/overflow/)
  assert.throws(() => frozenV1(row,{...scope,tenant:'other'}),/scope_mismatch/)
})
test('content hash is independent of scope, while the chain binds scope and link deltas', () => {
  const row = sealVersion(fields)
  for (const edit of [{tenant:'other'},{rels:[]},{branch:'candidate'},{epoch:2}]) {
    const changed = sealVersion({...fields,...edit})
    assert.equal(changed.h,row.h)
    assert.notEqual(changed.digest,row.digest)
    assert.throws(() => verifyVersion({...row,...edit}))
  }
  for (const edit of [{schema:2},{h:'0'},{step:65536},{seq:1},{seq:'01'},{gen:-1},{unexpected:1}])
    assert.throws(() => verifyVersion({...row,...edit} as Version))
  assert.throws(() => sealVersion({...fields,id:'\ud800'}))
  assert.throws(() => sealVersion({...fields,seq:'18446744073709551616'}))
  assert.throws(() => sealVersion({...fields,rels:[...fields.rels,...fields.rels]}))
})
