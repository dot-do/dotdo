import assert from 'node:assert/strict'
import {test} from 'node:test'
import {inventoryPage} from './inventory-page.ts'

test('inventory retains only resource counts, status and cursors',()=>{
  assert.deepEqual(inventoryPage('r2/buckets',true,{success:true,result:{buckets:[{name:'private'}]},
    result_info:{cursors:{after:'next'},total_count:3,total_pages:2}}),
    {kind:'list',size:1,cursor:'next',count:3,pages:2})
  assert.deepEqual(inventoryPage('workers/scripts',true,{success:true,result:[]}),
    {kind:'list',size:0,cursor:'',count:undefined,pages:undefined})
  assert.deepEqual(inventoryPage('workers/subdomain',true,{success:true,result:{subdomain:'private'}}),
    {kind:'subdomain',enabled:true})
  assert.deepEqual(inventoryPage('queues',false,{errors:[{code:123,message:'private'}]}),{kind:'error',code:123})
  for (const value of [42,0,false]) {
    for (const result_info of [{cursor:value},{cursors:{after:value}}]) {
      assert.throws(()=>inventoryPage('queues',true,{success:true,result:[],result_info}),/cursor/)
    }
  }
  assert.equal(inventoryPage('queues',true,{success:true,result:[],result_info:{cursor:'',cursors:{after:'next'}}}).cursor,'next')
  assert.throws(()=>inventoryPage('queues',true,{success:true,result:[],result_info:{total_count:-1}}),/count/)
  assert.throws(()=>inventoryPage('queues',true,{success:true,result:null}),/inventory response/)
})
