// No credentials or deployments. Read only public tracking and status feeds.
import assert from 'node:assert/strict'
const hints = ['weur', 'enam', 'wnam']
const tracker = 'https://where.durableobjects.live'
const status = 'https://www.cloudflarestatus.com/api/v2'
const percent = x => +(100*x).toFixed(2)
const sum = xs => xs.reduce((a,b)=>a+b,0)
async function get(url) {
  const r = await fetch(url, { redirect:'error', signal:AbortSignal.timeout(15000) })
  assert(r.ok, url+' '+r.status)
  return r
}
async function region(hint) {
  const html = await (await get(tracker+'/region/'+hint)).text()
  const text = html.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/g,'').replace(/<[^>]*>/g,' ').replace(/\s+/g,' ')
  const timestamp = text.match(/Data Updated At: [A-Za-z]+, (\d+ [A-Za-z]+ \d+) at ([\d:]+) UTC/)
  assert(timestamp, 'tracker update time unavailable')
  const updated = new Date(timestamp[1]+' '+timestamp[2]+' UTC').toISOString()
  const hosts = Object.fromEntries([...text.matchAll(/\(([A-Z]{3})\)\s*:\s*([\d.]+)% likelihood/g)].map(m=>[m[1],+m[2]]))
  assert(Math.abs(sum(Object.values(hosts))-100)<1, 'unexpected hinted distribution')
  return [hint,{ updated, hosts }]
}
const [response, regions, components, incidents] = await Promise.all([
  get(tracker+'/api/v3/data.json'), Promise.all(hints.map(region)),
  get(status+'/components.json').then(r=>r.json()), get(status+'/incidents/unresolved.json').then(r=>r.json())
])
const { hourly, coverage, colos } = await response.json()
const origins = Object.keys(colos)
const destinations = [...new Set(origins.flatMap(k=>Object.keys(colos[k].hosts)))].sort()
const hintedPct = Object.fromEntries(regions)
const selected = new Set([...regions.flatMap(([,r])=>Object.keys(r.hosts)), 'FRA','ORD','SFO','SEA'])
const unhintedPct = {}
for (const city of [...selected].sort()) {
  const hosts = colos[city]?.hosts
  if (!hosts) { unhintedPct[city] = null; continue }
  assert(Math.abs(sum(Object.values(hosts).map(x=>x.likelihood))-1)<.01)
  unhintedPct[city] = Object.fromEntries(Object.entries(hosts).map(([code,x])=>[code,percent(x.likelihood)]))
}
const services = Object.fromEntries(components.components.map(c=>[c.name.match(/\(([A-Z]{3})\)$/)?.[1] ?? c.name,c.status]))
const service = 'Durable Objects'
assert(services[service])
const related = incidents.incidents.filter(i => i.components?.some(c=>c.name===service) || /durable object/i.test(i.name))
const report = {
  fetchedAt:new Date().toISOString(), v3ResponseDate:response.headers.get('date'),
  trackerHourlyAllModes:hourly, trackerCoveragePct:percent(coverage),
  unhinted:{ origins:origins.length, destinations,
    originsWithSelf:origins.filter(k=>Object.hasOwn(colos[k].hosts,k)).length,
    originsWithSelfOnly:origins.filter(k=>colos[k].hosts[k]?.likelihood===1).length },
  hintedPct, unhintedPct,
  status:{ durableObjects:services[service], unresolved:incidents.incidents.length,
    unresolvedNamingDurableObjects:related.map(i=>i.shortlink),
    selectedColos:Object.fromEntries(Object.keys(unhintedPct).map(k=>[k,services[k] ?? 'unknown'])) }
}
console.log(JSON.stringify(report,null,2))
