import { Projection } from '../../src/projection/index.ts'
import { dataset,scope } from './fixtures.ts'
import type { Version } from 'digital-objects/durable-contract'

export default {
  async fetch(req: Request, env: {INDEX:R2Bucket}) {
    const app = new Projection(env.INDEX)
    if (req.method === 'POST') {
      const rows = await req.json() as Version[]
      return Response.json(await app.publish(scope,rows,rows))
    }
    return Response.json(await app.query([scope],{kind:'incoming',target:dataset}))
  }
}
