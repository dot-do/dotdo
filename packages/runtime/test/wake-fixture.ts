import type {Route} from 'digital-objects/durable-contract'
import {Owner as Base,withOwnerWake,type OwnerWake} from '../src/worker.ts'
export {Registry} from '../src/worker.ts'
export default withOwnerWake()

export class Owner extends Base implements OwnerWake {
  async wake(route:Route,through:number,caller:{actor:string,session:string}) {
    console.log('fixture-owner-wake')
    const id=through===123?'one':'two'
    const {committed:head,rows}=await this.getMany(route,[{type:'Wake',id}])
    if (rows[0]) {
      // Synthetic responses exercise validation before the gateway observes the new head.
      const empty={accepted:0,more:false,committed:head}
      switch (through) {
        case 125: return {...empty,committed:undefined as never}
        case 126: return {...empty,committed:{...head,digest:'bad'}}
        case 127: return {...empty,committed:{...head,owner:'other'}}
        case 128: return {...empty,accepted:-1}
        case 129: return {...empty,more:1 as never}
        case 130: return {...empty,committed:{...head,seq:'0',digest:'0'.repeat(64)}}
        default: return empty
      }
    }
    const committed=await this.mutate(route,{...caller,type:'Wake',id,event:'accepted',expected:'0',
      act:id,key:id,step:0,data:JSON.stringify({through})})
    if (through===124) throw Error('lost_reply')
    return {accepted:1,more:true,committed}
  }
}
