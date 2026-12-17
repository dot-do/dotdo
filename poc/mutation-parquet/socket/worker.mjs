import { DurableObject } from 'cloudflare:workers'
import { digest, check } from '../shared.mjs'
import { event } from '../transport/k2-fixture.mjs'

// Fixed timestamps make both transports and exact retries byte-for-byte comparable.
const stamp = 1797510000000
export function packet(seq, width) {
  const rows = Array.from({ length: width }, (_, i) => JSON.stringify(event((seq - 1) * width + i, stamp)))
  return seq + '\n' + rows.join('\n')
}

export class Receiver extends DurableObject {
  boot = crypto.randomUUID()
  constructor(ctx, env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec('CREATE TABLE IF NOT EXISTS inbox(seq INTEGER PRIMARY KEY, body TEXT NOT NULL)')
  }

  fetch(request) {
    check(request.headers.get('Upgrade') === 'websocket', 'expected upgrade')
    const [client, server] = Object.values(new WebSocketPair())
    this.ctx.acceptWebSocket(server)
    return new Response(null, { status: 101, webSocket: client })
  }

  // Same durable acceptance boundary for RPC and WebSocket. One sender per
  // receiver in this fixture. Never use a connection as an owner's identity.
  async append(frame) {
    check(typeof frame === 'string' && frame.length <= 400000, 'bad packet')
    const seq = Number(frame.split('\n', 1)[0])
    check(Number.isSafeInteger(seq) && seq > 0, 'bad sequence')
    const replay = this.ctx.storage.transactionSync(() => {
      const high = this.sql.exec('SELECT coalesce(max(seq),0) AS high FROM inbox').one().high
      if (seq <= high) {
        check(this.sql.exec('SELECT body FROM inbox WHERE seq=?', seq).one().body === frame, 'conflict')
        return true
      }
      check(seq === high + 1, 'gap')
      this.sql.exec('INSERT INTO inbox VALUES(?,?)', seq, frame)
      return false
    })
    await this.ctx.storage.sync()
    return { seq, replay, sha: await digest(frame) }
  }

  async webSocketMessage(ws, frame) {
    try { ws.send(JSON.stringify(await this.append(frame))) }
    catch { ws.close(1008, 'uncommitted or invalid receipt') }
  }

  webSocketClose(ws) { ws.close(1000) }
  webSocketError(ws) { ws.close(1011) }

  // Independent readback after timing. Verify every stored byte and watermark.
  verify({ width, count }) {
    let bytes = 0, batches = 0
    for (const { seq, body } of this.sql.exec('SELECT seq,body FROM inbox ORDER BY seq')) {
      check(seq === ++batches && body === packet(seq, width), 'incorrect stored bytes')
      bytes += new TextEncoder().encode(body).length
    }
    check(batches === count, 'incorrect watermark')
    return { batches, rows: width * count, bytes, sockets: this.ctx.getWebSockets().length, boot: this.boot }
  }
}

export class Sender extends DurableObject {
  async connect(target) {
    const response = await target.fetch('https://receiver.local/connect', { headers: { Upgrade: 'websocket' } })
    const ws = response.webSocket
    check(response.status === 101 && ws, 'upgrade failed')
    ws.accept() // Outbound client. Only the server side can hibernate.
    this.ws = ws
  }

  close() {
    this.ws?.close(1000)
    this.ws = null
  }

  exchange(frame) {
    const ws = this.ws
    return new Promise((resolve, reject) => {
      const finish = event => {
        clearTimeout(timeout)
        for (const type of ['message', 'close', 'error']) ws.removeEventListener(type, finish)
        if (event?.type === 'message') {
          try { return resolve(JSON.parse(event.data)) } catch {}
        }
        this.close()
        reject(Error('missing receipt'))
      }
      const timeout = setTimeout(finish, 5000)
      for (const type of ['message', 'close', 'error']) ws.addEventListener(type, finish)
      try { ws.send(frame) } catch { finish() }
    })
  }

  async relay({ name, mode, width, first, count }) {
    check(!this.busy, 'single flight only')
    this.busy = true
    try {
      const target = this.env.RECEIVERS.getByName(name)
      let upgrades = 0, replays = 0
      if (mode === 'socket' && this.ws?.readyState !== WebSocket.OPEN) {
        await this.connect(target)
        upgrades++
      }
      for (let seq = first; seq < first + count; seq++) {
        const frame = packet(seq, width)
        const receipt = mode === 'socket' ? await this.exchange(frame) : await target.append(frame)
        check(receipt.seq === seq && receipt.sha === await digest(frame), 'wrong receipt')
        if (receipt.replay) replays++
      }
      return { upgrades, replays }
    } finally { this.busy = false }
  }
}

export default {
  async fetch(request, env) {
    const args = await request.json()
    const { name, mode, count, width, first } = args
    check(/^[a-z0-9-]{1,48}$/.test(name) && ['socket', 'rpc'].includes(mode), 'bad run')
    const sender = env.SENDERS.getByName(name)
    const path = new URL(request.url).pathname
    if (path === '/close') {
      await sender.close()
      return Response.json({ closed: true })
    }
    check([1, 100, 500].includes(width) && Number.isInteger(count) && count > 0 && count <= 100 &&
      Number.isInteger(first) && first >= 1 && (first + count - 1) * width <= 5000, 'out of bounds')
    try {
      if (path === '/verify') return Response.json(await env.RECEIVERS.getByName(name).verify(args))
      check(path === '/relay', 'bad path')
      return Response.json(await sender.relay(args))
    } catch (err) { return Response.json({ error: err.message }, { status: 409 }) }
  },
}
