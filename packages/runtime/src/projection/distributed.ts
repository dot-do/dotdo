import {DurableObject} from 'cloudflare:workers'
import {scopeKey, sha256} from 'digital-objects/durable-contract'
import {check, type PartitionJob, type ProjectorCount, type ProjectorPool} from './model.ts'
import {runPartition} from './parts.ts'

const workerName = (job:PartitionJob) =>
  sha256(JSON.stringify(['projection-v1',scopeKey(job.scope),job.count,job.lane]))

/** Private RPC binding. Each object writes immutable fragments only. */
export class Projector extends DurableObject<{INDEX:R2Bucket}> {
  async project(job:PartitionJob) {
    check(this.ctx.id.name===workerName(job),'wrong projection worker')
    return runPartition(this.env.INDEX,job,sha256(this.ctx.id.toString()))
  }
}

/** Inject this pool when publishing. Ordinary readers need only their R2 binding. */
export function projectors(namespace:DurableObjectNamespace<Projector>, count:ProjectorCount):ProjectorPool {
  check([1,4,16].includes(count),'invalid projector count')
  return {
    count,
    async run(job) {
      const id = namespace.idFromName(workerName(job))
      const result = await namespace.get(id).project(job)
      check(result.meter.worker===sha256(id.toString()),'wrong projection worker')
      return result
    },
  }
}
