// Red control only. Exercise the shipped connection across independent workerd processes.
import {DigitalObjectsService} from '../../../../primitives.org.ai/packages/digital-objects/src/worker.ts'
export default {
  async fetch(request: Request) {
    const {scope,command:c} = await request.json() as any
    const provider = new DigitalObjectsService(scope.ns)
    if (c.event === 'create') {
      await provider.defineNoun({name:c.type})
      return Response.json(await provider.create(c.type,JSON.parse(c.data),c.id))
    }
    const prior = await provider.get('receipt:' + c.key)
    if (prior) return Response.json(prior.data)
    const edition = await provider.get<{remaining:number,next:number}>(c.id)
    if (!edition) return new Response('missing edition and receipt after restart',{status:409})
    if (!edition.data.remaining) return new Response('sold_out',{status:409})
    const result = {order:c.reserve.order,print:edition.data.next}
    await provider.update(c.id,{remaining:0,next:result.print+1})
    await provider.defineNoun({name:'Receipt'})
    await provider.create('Receipt',{result},'receipt:' + c.key)
    return Response.json({result})
  }
}
