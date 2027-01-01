// Miniflare only. Drive the real alarm handler through the private DO binding.
import { Probe as IdleProbe } from './idle-worker.mjs'
export { default } from './idle-worker.mjs'

export class Probe extends IdleProbe {
  async record(label, kind) {
    this.moved = this.env.MOVES && label === 'week' && this.ctx.id.name === 'week-west-wipe0'
    return super.record(label, kind)
  }

  async location() {
    const name = this.ctx.id.name
    const west = name.includes('west') !== name.includes('-new')
    return west && !this.moved ? 'ORD' : 'LHR'
  }

  async schedule(state) {
    await super.schedule(state)
    // Let the test evict the subjects before the next short alarm fires.
    if (state.next === 'clearAgain' || state.next === 'untouched') await this.db.setAlarm(Date.now() + 60_000)
  }

  async fetch() {
    const state = await this.db.get('state')
    state.due = Date.now()
    await this.db.put('state', state)
    await this.alarm()
    return Response.json(await this.report())
  }
}
