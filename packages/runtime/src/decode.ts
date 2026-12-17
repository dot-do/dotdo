import {canonical, verifyVersion, type Version} from 'digital-objects/durable-contract'

export function decode(text:string, wrapped:boolean): Version[] {
  if (text.length>16*1024*1024) throw Error('archive_budget')
  const lines = text.trimEnd().split('\n')
  const rows:Version[]=[]
  for (const line of lines) {
    const message = wrapped ? JSON.parse(line) : {payload:line}
    for (const item of Array.isArray(message) ? message : [message]) {
      if (!item || Object.keys(item).length!==1 || typeof item.payload!=='string' || rows.length>=32_768) throw Error('invalid_payload')
      const row = JSON.parse(item.payload)
      if (row?.schema!==1) throw Error('unknown_sink_schema')
      verifyVersion(row)
      if (canonical(row)!==item.payload) throw Error('invalid_payload')
      rows.push(row)
    }
  }
  if (!rows.length) throw Error('invalid_payload')
  return rows
}
