// A fixed campaign. No network, accounts or deployment by importing this file.
import { check, finishAll } from '../shared.mjs'

const initial = { callers: 1, sources: 100, width: 50, parallel: false, reducer: false }
const concurrent = { ...initial, callers: 10 }
const parallel = { ...concurrent, parallel: true }
const reducer = { ...parallel, reducer: true }
const large = { ...reducer, width: 150 }
const layouts = {
  A: initial, B: concurrent, C: parallel, D: reducer,
  E: { ...reducer, sources: 10, width: 500 },
  F: large, G: large, H: { ...large, inline: true },
}
const schedule = orders => orders.flatMap((order, i) => [...order].map(code => ({ id: code + i, ...layouts[code] })))
export const trials = schedule(['ABCDE', 'DECAB', 'BDAEC', 'F'])
export const followup = schedule(['GH', 'HG', 'GH'])

// Validate the full listing before either the Worker or the controller deletes anything.
export function fixtureKeys(objects, selected) {
  const reverse = new Set(selected ? selected.map(t => 'reverse/' + t.id + '.json') : ['reverse/current.json'])
  const keys = objects.map(o => o.key)
  check(keys.length < 300 && keys.every(key => reverse.has(key) ||
    /^(heads\/[a-f0-9]{64}\.json|[a-f0-9]{64}\.parquet)$/.test(key)), 'unexpected keys')
  return keys
}

export async function campaign(invoke, results, log = () => {}, selected = trials) {
  const groups = (n, path) => finishAll(Array.from({ length: n }, (_, i) => invoke(path + '/' + i)))
  await groups(10, '/warm')
  for (const trial of selected) {
    const { id, callers, sources, width } = trial, count = width * sources
    const path = '/tune/' + id
    await invoke(path + '/ready')
    const start = performance.now()
    const groupsSent = await groups(callers, path + '/send')
    const intakeMs = performance.now() - start
    const total = k => groupsSent.reduce((n, item) => n + item[k], 0)
    if (total('accepted') !== count) throw Error('incomplete intake')
    const commit = await invoke(path + '/commit')
    const wallMs = performance.now() - start
    const verification = await invoke(path + '/verify')
    if (verification.rows !== count) throw Error('incomplete verification')
    const entry = {
      ...trial, count, intakeMs, intakePerSecond: count * 1000 / intakeMs,
      wallMs, throughIndexPerSecond: count * 1000 / wallMs, bytes: total('bytes'),
      intakeWrites: total('writes'), clientGroups: groupsSent, commit, verification,
    }
    results.push(entry)
    log(id, 'verified', count, 'in', Math.round(wallMs), 'ms including reverse,', Math.round(entry.throughIndexPerSecond), 'mutations/s')
  }
}
