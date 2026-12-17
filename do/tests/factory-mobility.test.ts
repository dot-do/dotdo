import { expect, it, vi } from 'vitest'
import { Business, DOWithMobility } from '../factory'

// Keep the factory test independent of the Worker's bindings and handler graph.
vi.mock('../DO', () => ({ DO: class {} }))

it('rejects unsupported transfers before accessing storage or publishing migration events', async () => {
  const list = vi.fn(async () => [{ id: 'source' }])
  const find = vi.fn(async () => [])
  const emit = vi.fn()
  const source: DOWithMobility = Object.create(DOWithMobility.prototype, {
    things: { value: { list } },
    relationships: { value: { find } },
    events: { value: { emit } },
  })
  const target = 'https://target.example'
  for (const mode of ['atomic', 'staged', 'eventual', 'resumable'] as const) {
    await expect(source.clone(target, { mode })).rejects.toThrow(/not supported/)
  }
  await expect(source.fork({ to: target })).rejects.toThrow(/not supported/)
  await expect(source.move('weur')).rejects.toThrow(/not supported/)
  await expect(source.move(target, { deleteSource: true, merge: true })).rejects.toThrow(/not supported/)
  await expect(source.commitClone('token')).rejects.toThrow(/not supported/)
  await expect(source.abortClone('token')).rejects.toThrow(/not supported/)
  expect(list).not.toHaveBeenCalled()
  expect(find).not.toHaveBeenCalled()
  expect(emit).not.toHaveBeenCalled()
})

it('does not invent business metrics and derives ARR from a supplied MRR', async () => {
  const business: Business = Object.create(Business.prototype)
  await expect(business.getMRR()).rejects.toThrow(/analytics/i)
  await expect(business.getARR()).rejects.toThrow(/analytics/i)
  await expect(business.getChurn()).rejects.toThrow(/analytics/i)
  await expect(business.getNRR()).rejects.toThrow(/analytics/i)
  business.getMRR = async () => 25
  await expect(business.getARR()).resolves.toBe(300)
})
