import { test } from 'node:test'
import { laboratory,simulate } from './runtime.ts'
import { exercise } from './trial.mjs'

test('a lost activation, bad image and torn tail cannot produce a second writer',async()=>{
  await laboratory(env=>simulate(env,remote=>exercise({...env,remote,faults:true},{})))
})
