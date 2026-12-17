// Forecast a single 30-day account month. Every meter, including known zeros,
// is required. Defaults reflect Workers Paid and existing R2 Standard in Dec 2026.
const M = 1e6
// [included, unit size, USD/unit, round up after the allowance]
const rates = {
  workerRequests: [10*M, M, .30], workerCpuMs: [30*M, M, .02],
  doRequests: [M, M, .15, true], doGBSeconds: [400000, M, 12.50, true],
  sqlReads: [25000*M, M, .001, true], sqlWrites: [50*M, M, 1, true], sqlGB: [5, 1, .20, true],
  r2Writes: [M, M, 4.50, true], r2Reads: [10*M, M, .36, true], r2GB: [10, 1, .015, true],
}
const meters = Object.keys(rates)
function check(ok, reason) { if (!ok) throw Error(reason) }
function amount(value, key) {
  check(Number.isFinite(value) && value >= 0, 'missing or invalid ' + key)
  return value
}

// Intervals in seconds for ONE object. Include idle non-hibernatable time.
export function activeGBSeconds(intervals) {
  let end = 0, seconds = 0
  for (const [a, b] of [...intervals].sort(([a], [b]) => a - b)) {
    check(amount(a, 'start') <= amount(b, 'end'), 'invalid interval')
    seconds += Math.max(0, b - Math.max(end, a))
    end = Math.max(end, b)
  }
  return seconds * .128
}

export function bill(usage, mode = 'paid', r2Price = .015) {
  check(['paid', 'unit'].includes(mode), 'invalid mode')
  const paid = mode === 'paid'
  const usd = { plan: paid ? 5 : 0 }
  for (const [key, [included, unit, rate, round]] of Object.entries(rates)) {
    const units = Math.max(0, amount(usage?.[key], key) - (paid ? included : 0)) / unit
    usd[key] = (key === 'r2GB' ? amount(r2Price, 'r2Price') : rate) * (paid && round ? Math.ceil(units) : units)
  }
  usd.total = amount(Object.values(usd).reduce((a, b) => a + b), 'total')
  return usd
}

const resources = ['cpuMsPerSec', 'memoryMB', 'diskGB', 'rps', 'readsPerSec', 'writesPerSec']
function hostCost(h) {
  check(typeof h?.canAdd === 'boolean', 'unknown capacity')
  let extraNode = false
  for (const k of resources) {
    const safe = amount(h.safe?.[k], 'safe.' + k)
    const free = amount(h.free?.[k], 'free.' + k)
    const peak = amount(h.peak?.[k], 'peak.' + k)
    check(free <= safe && peak <= safe, 'capacity ' + k)
    if (peak > free) extraNode = true
  }
  check(!extraNode || h.canAdd, 'no spare host')
  const node = amount(h.nodeUSD, 'nodeUSD')
  const machine = extraNode ? node : 0
  const operations = amount(h.opsUSD, 'opsUSD')
  const network = amount(h.networkGB, 'networkGB') * amount(h.usdPerGB, 'usdPerGB')
  const io = (amount(h.readOps, 'readOps') * amount(h.usdPerMReads, 'usdPerMReads') +
    amount(h.writeOps, 'writeOps') * amount(h.usdPerMWrites, 'usdPerMWrites')) / M
  return { extraNode, machine, operations, network, io, total: amount(machine + operations + network + io, 'host') }
}

// previous is the last returned state for this exact object. Only the external
// placement registry can change current or lastMove. Null lastMove means never.
export function recommend(input) {
  const { id, current, epoch, lastMove, previous, r2Price } = input ?? {}
  const state = { id, current, epoch, lastMove, streak: 0 }
  let comparison
  const result = (recommendation, reason) => ({ recommendation, reason, state, comparison })
  try {
    check(typeof id === 'string' && id && ['managed', 'self'].includes(current), 'invalid placement')
    check(Number.isSafeInteger(epoch) && epoch >= 0, 'invalid epoch')
    check(lastMove === null || (Number.isSafeInteger(lastMove) && lastMove >= 0 && lastMove <= epoch), 'unknown cutover')
    if (previous) {
      check(previous.id === id && Number.isSafeInteger(previous.epoch), 'unrelated state')
      if (previous.epoch >= epoch) return { ...result('blocked', 'stale epoch'), state: { ...previous, streak: 0 } }
      check(Number.isSafeInteger(previous.streak) && previous.streak >= 0 && previous.streak <= 3, 'invalid streak')
      if (current !== previous.current || lastMove !== previous.lastMove)
        check(lastMove != null && lastMove > previous.epoch, 'unconfirmed cutover')
    }
    check(input.complete === true, 'incomplete telemetry')
    for (const gate of ['privacy', 'slo', 'parity', 'recovery']) check(input.eligible?.[gate] === true, 'gate ' + gate)
    const host = hostCost(input.host)
    const baseline = bill(input.other, 'paid', r2Price).total
    function route(m, extra) {
      const unit = bill(m, 'unit', r2Price).total + extra
      check(m.doGBSeconds <= .128 * 86400 * 30, 'overlapping DO duration')
      const combined = Object.fromEntries(meters.map(k => [k, input.other[k] + m[k]]))
      const account = bill(combined, 'paid', r2Price).total
      return { account, paid: account - baseline + extra, unit }
    }
    const managed = route(input.managed, 0), self = route(input.self, host.total)
    const [from, to] = current === 'managed' ? [managed, self] : [self, managed]
    const paidSaving = from.paid - to.paid, unitSaving = from.unit - to.unit
    const monthly = Math.min(paidSaving, unitSaving)
    const reserve = amount(input.moveUSD, 'moveUSD') + amount(input.returnUSD, 'returnUSD')
    const net90 = 3 * monthly - reserve
    comparison = { baseline, managed, self, host, paidSaving, unitSaving, monthly, reserve, net90 }
    if (lastMove !== null && epoch - lastMove < 4) return result('hold', 'cooldown')
    if (monthly < 10 || paidSaving < .2 * from.paid || unitSaving < .2 * from.unit || net90 < 10)
      return result('hold', 'savings')
    const consecutive = previous?.epoch === epoch - 1 && previous.current === current && previous.lastMove === lastMove
    state.streak = consecutive ? Math.min(3, previous.streak + 1) : 1
    if (state.streak < 3) return result('hold', 'confirming')
    return result(current === 'managed' ? 'review-self' : 'review-managed', 'sustained savings')
  } catch (error) {
    return result('blocked', error.message)
  }
}
