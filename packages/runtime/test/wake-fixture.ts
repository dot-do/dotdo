import type {Route} from 'digital-objects/durable-contract'
import {Owner as Base,withOwnerWake,type OwnerWake} from '../src/worker.ts'
export {Registry} from '../src/worker.ts'
export default withOwnerWake()

export class Owner extends Base implements OwnerWake {
  async wake(route:Route,through:number,caller:{actor:string,session:string}) {
    console.log('fixture-owner-wake')
    if (await this.get(route,'Wake','one')) return {accepted:0,more:false}
    const committed=await this.mutate(route,{...caller,type:'Wake',id:'one',event:'accepted',expected:'0',
      act:'fixture',key:'fixture',step:0,data:JSON.stringify({through})})
    return {accepted:1,more:true,committed}
  }
}
