// A fixed campaign. No network, accounts or deployment by importing this file.
const layouts = {
  A: { callers: 1, sources: 100, width: 50, parallel: false, reducer: false },
  B: { callers: 10, sources: 100, width: 50, parallel: false, reducer: false },
  C: { callers: 10, sources: 100, width: 50, parallel: true, reducer: false },
  D: { callers: 10, sources: 100, width: 50, parallel: true, reducer: true },
  E: { callers: 10, sources: 10, width: 500, parallel: true, reducer: true },
  F: { callers: 10, sources: 100, width: 150, parallel: true, reducer: true },
  G: { callers: 10, sources: 100, width: 150, parallel: true, reducer: true },
  H: { callers: 10, sources: 100, width: 150, parallel: true, reducer: true, inline: true },
}
export const trials = ['ABCDE', 'DECAB', 'BDAEC', 'F'].flatMap((order, i) =>
  [...order].map(code => ({ id: code + i, ...layouts[code] })))
export const followup = ['GH', 'HG', 'GH'].flatMap((order, i) =>
  [...order].map(code => ({ id: code + i, ...layouts[code] })))

export async function campaign(invoke, results, log = () => {}, selected = trials) {
  // Let each existing call finish even when another fails before cleaning up.
  async function groups(n, path) {
    const done = await Promise.allSettled(Array.from({ length: n }, (_, i) => invoke(path + '/' + i)))
    for (const item of done) if (item.status === 'rejected') throw item.reason
    return done.map(item => item.value)
  }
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
