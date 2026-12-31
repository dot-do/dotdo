// Real node:sqlite benchmark for Pack-4:
//   1. Registry metadata (WITHOUT ROWID vs rowid) & telemetry (table vs ring vs packed)
//   2. Packed projector 5,000 mutations + GC (delete vs epoch-drop) + R-3 crash/restart verification
//
// Cloudflare DO SQLite billing rule:
//   - $1.00 / 1M rows written vs $0.001 / 1M rows read (1,000x ratio)
//   - Every row written to a table with a rowid + TEXT PRIMARY KEY bills 2x (table + PK index)
//   - WITHOUT ROWID stores the PK in one clustered B-tree (1x)
//   - Every secondary index adds +1 write on INSERT and +1 write on DELETE
//   - DELETE bills 1 + N_idx per row; DROP TABLE bills 0 rows.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const TELEMETRY_WINDOW = 32

function countSecondaryIndexes(db, table) {
  const indexes = db.prepare(`PRAGMA index_list(${table})`).all()
  return indexes.filter(idx => idx.origin === 'c' || idx.origin === 'u').length
}

function isWithoutRowid(db, table) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table)
  return /\bWITHOUT\s+ROWID\b/i.test(row?.sql ?? '')
}

// ---------- 1. Registry Metadata: rowid vs WITHOUT ROWID ----------
function benchMetadata() {
  const results = {}
  for (const mode of ['legacy-rowid', 'without-rowid']) {
    const db = new DatabaseSync(':memory:')
    const suffix = mode === 'without-rowid' ? ' WITHOUT ROWID' : ''
    db.exec(`
      CREATE TABLE spaces(scope TEXT PRIMARY KEY, roster TEXT NOT NULL)${suffix};
      CREATE TABLE routes(k TEXT PRIMARY KEY, route TEXT NOT NULL, name TEXT NOT NULL,
        desired TEXT NOT NULL, created INTEGER NOT NULL, audited TEXT)${suffix};
      CREATE TABLE read_flags(scope TEXT, kind TEXT, pin TEXT, PRIMARY KEY(scope,kind))${suffix};
      CREATE TABLE recoveries(id TEXT PRIMARY KEY, scope TEXT NOT NULL, active INTEGER NOT NULL, record TEXT NOT NULL)${suffix};
      CREATE UNIQUE INDEX restoring ON recoveries(scope) WHERE active=0;
      CREATE TABLE retired(k TEXT, epoch INTEGER, record TEXT NOT NULL, PRIMARY KEY(k,epoch))${suffix};
      CREATE TABLE observations(k TEXT, epoch INTEGER, seen INTEGER, colo TEXT, runtime TEXT, operations INTEGER,
        PRIMARY KEY(k,epoch,seen,colo))${suffix};
    `)
    const tables = ['spaces', 'routes', 'read_flags', 'recoveries', 'retired', 'observations']
    const ops = [
      ['spaces', 'INSERT INTO spaces VALUES(?,?)', ['s1', 'r1']],
      ['routes', 'INSERT INTO routes VALUES(?,?,?,?,?,NULL)', ['k1', '{}', 'n1', 'auto', 1]],
      ['read_flags', 'INSERT INTO read_flags VALUES(?,?,?)', ['s1', 'point', 'abc']],
      ['recoveries', 'INSERT INTO recoveries VALUES(?,?,?,?)', ['rec1', 's1', 0, '{}']],
      ['retired', 'INSERT INTO retired VALUES(?,?,?)', ['k1', 1, '{}']],
      ['observations', "INSERT INTO observations VALUES(?,?,?,?,'workerd',1)", ['k1', 1, 100, 'ORD']],
    ]
    let billedPerRound = 0
    for (const [table, sql, args] of ops) {
      const r = db.prepare(sql).run(...args)
      const pkFactor = isWithoutRowid(db, table) ? 1 : 2
      const secIdx = countSecondaryIndexes(db, table)
      billedPerRound += Number(r.changes) * (pkFactor + secIdx)
    }
    const perTable = {}
    for (const table of tables) {
      perTable[table] = {
        withoutRowid: isWithoutRowid(db, table),
        secondaryIndexes: countSecondaryIndexes(db, table),
      }
    }
    db.close()
    results[mode] = { billedPerRound, avgPerTableInsert: +(billedPerRound / ops.length).toFixed(3), perTable }
  }
  return results
}

// ---------- 2. Registry Telemetry: table vs ring vs packed ----------
function compareOrder(a, b) {
  if (a.seen !== b.seen) return b.seen - a.seen
  if (a.started !== b.started) return b.started - a.started
  if (a.ordinal !== b.ordinal) return b.ordinal - a.ordinal
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function benchTelemetry() {
  const totalTicks = 200
  const warmup = 40 // steady state starts once 32-slot window is full
  const egressEvery = 10
  const out = {}

  for (const mode of ['table', 'ring', 'packed']) {
    const db = new DatabaseSync(':memory:')
    if (mode === 'table') {
      db.exec(`
        CREATE TABLE samples(k TEXT, epoch INTEGER, id TEXT, seen INTEGER NOT NULL,
          started INTEGER NOT NULL, ordinal INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(k,epoch,id)) WITHOUT ROWID;
        CREATE INDEX sample_time ON samples(k,epoch DESC,seen DESC,started DESC,ordinal DESC,id);
        CREATE TABLE egress_history(k TEXT, epoch INTEGER, id TEXT, seen INTEGER NOT NULL,
          started INTEGER NOT NULL, ordinal INTEGER NOT NULL, colo TEXT NOT NULL,
          PRIMARY KEY(k,epoch,id)) WITHOUT ROWID;
        CREATE INDEX egress_time ON egress_history(k,epoch DESC,seen DESC,started DESC,ordinal DESC,id);
      `)
    } else if (mode === 'ring') {
      db.exec(`
        CREATE TABLE sample_ring(k TEXT, epoch INTEGER, slot INTEGER, id TEXT NOT NULL,
          seen INTEGER NOT NULL, started INTEGER NOT NULL, ordinal INTEGER NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY(k,epoch,slot)) WITHOUT ROWID;
        CREATE TABLE egress_ring(k TEXT, epoch INTEGER, slot INTEGER, id TEXT NOT NULL,
          seen INTEGER NOT NULL, started INTEGER NOT NULL, ordinal INTEGER NOT NULL, colo TEXT NOT NULL,
          PRIMARY KEY(k,epoch,slot)) WITHOUT ROWID;
      `)
    } else {
      db.exec(`
        CREATE TABLE sample_packed(k TEXT, epoch INTEGER, samples TEXT NOT NULL, egress TEXT NOT NULL,
          PRIMARY KEY(k,epoch)) WITHOUT ROWID;
      `)
    }

    const secIdx = mode === 'table'
      ? countSecondaryIndexes(db, 'samples')
      : mode === 'ring' ? countSecondaryIndexes(db, 'sample_ring') : countSecondaryIndexes(db, 'sample_packed')
    const eSecIdx = mode === 'table'
      ? countSecondaryIndexes(db, 'egress_history')
      : mode === 'ring' ? countSecondaryIndexes(db, 'egress_ring') : countSecondaryIndexes(db, 'sample_packed')

    let steadyPlainWrites = 0, steadyPlainTicks = 0
    let steadyEgressWrites = 0, steadyEgressTicks = 0
    let totalWrites = 0, totalReads = 0
    const start = performance.now()

    for (let i = 1; i <= totalTicks; i++) {
      const id = String(i).padStart(8, '0')
      const seen = 1000 + i
      const started = 500
      const ordinal = i
      const payload = JSON.stringify({ id, seen, ordinal, cpu: 123, mem: 456 })
      const hasEgress = i % egressEvery === 0
      const colo = 'ORD'
      let tickWrites = 0
      let tickReads = 0

      if (mode === 'table') {
        const ins = db.prepare('INSERT INTO samples VALUES(?,?,?,?,?,?,?)').run('k1', 1, id, seen, started, ordinal, payload)
        tickWrites += Number(ins.changes) * (1 + secIdx)
        const del = db.prepare(`DELETE FROM samples WHERE k=? AND epoch=? AND id IN
          (SELECT id FROM samples WHERE k=? AND epoch=?
            ORDER BY seen DESC,started DESC,ordinal DESC,id LIMIT -1 OFFSET 32)`).run('k1', 1, 'k1', 1)
        tickWrites += Number(del.changes) * (1 + secIdx)
        tickReads += 33
        if (hasEgress) {
          const eIns = db.prepare('INSERT OR IGNORE INTO egress_history VALUES(?,?,?,?,?,?,?)').run('k1', 1, id, seen, started, ordinal, colo)
          tickWrites += Number(eIns.changes) * (1 + eSecIdx)
          const eDel = db.prepare(`DELETE FROM egress_history WHERE k=? AND epoch=? AND id IN
            (SELECT id FROM egress_history WHERE k=? AND epoch=?
              ORDER BY seen DESC,started DESC,ordinal DESC,id LIMIT -1 OFFSET 32)`).run('k1', 1, 'k1', 1)
          tickWrites += Number(eDel.changes) * (1 + eSecIdx)
          tickReads += 33
        }
      } else if (mode === 'ring') {
        const existing = db.prepare('SELECT slot,id,seen,started,ordinal FROM sample_ring WHERE k=? AND epoch=?').all('k1', 1)
        tickReads += existing.length
        if (existing.length < TELEMETRY_WINDOW) {
          const ins = db.prepare('INSERT INTO sample_ring VALUES(?,?,?,?,?,?,?,?)').run('k1', 1, existing.length, id, seen, started, ordinal, payload)
          tickWrites += Number(ins.changes) * (1 + secIdx)
        } else {
          let victim = existing[0]
          for (let j = 1; j < existing.length; j++) if (compareOrder(existing[j], victim) > 0) victim = existing[j]
          const upd = db.prepare('UPDATE sample_ring SET id=?,seen=?,started=?,ordinal=?,payload=? WHERE k=? AND epoch=? AND slot=?')
            .run(id, seen, started, ordinal, payload, 'k1', 1, victim.slot)
          tickWrites += Number(upd.changes) * (1 + secIdx)
        }
        if (hasEgress) {
          const eExisting = db.prepare('SELECT slot,id,seen,started,ordinal FROM egress_ring WHERE k=? AND epoch=?').all('k1', 1)
          tickReads += eExisting.length
          if (eExisting.length < TELEMETRY_WINDOW) {
            const ins = db.prepare('INSERT INTO egress_ring VALUES(?,?,?,?,?,?,?,?)').run('k1', 1, eExisting.length, id, seen, started, ordinal, colo)
            tickWrites += Number(ins.changes) * (1 + eSecIdx)
          } else {
            let victim = eExisting[0]
            for (let j = 1; j < eExisting.length; j++) if (compareOrder(eExisting[j], victim) > 0) victim = eExisting[j]
            const upd = db.prepare('UPDATE egress_ring SET id=?,seen=?,started=?,ordinal=?,colo=? WHERE k=? AND epoch=? AND slot=?')
              .run(id, seen, started, ordinal, colo, 'k1', 1, victim.slot)
            tickWrites += Number(upd.changes) * (1 + eSecIdx)
          }
        }
      } else {
        const row = db.prepare('SELECT samples,egress FROM sample_packed WHERE k=? AND epoch=?').get('k1', 1)
        const samples = row ? JSON.parse(row.samples) : []
        const egress = row ? JSON.parse(row.egress) : []
        tickReads += row ? 1 : 0
        samples.push({ id, seen, started, ordinal, payload })
        samples.sort(compareOrder)
        if (samples.length > TELEMETRY_WINDOW) samples.length = TELEMETRY_WINDOW
        if (hasEgress) {
          egress.push({ id, seen, started, ordinal, colo })
          egress.sort(compareOrder)
          if (egress.length > TELEMETRY_WINDOW) egress.length = TELEMETRY_WINDOW
        }
        if (row) {
          const upd = db.prepare('UPDATE sample_packed SET samples=?,egress=? WHERE k=? AND epoch=?')
            .run(JSON.stringify(samples), JSON.stringify(egress), 'k1', 1)
          tickWrites += Number(upd.changes) * (1 + secIdx)
        } else {
          const ins = db.prepare('INSERT INTO sample_packed VALUES(?,?,?,?)')
            .run('k1', 1, JSON.stringify(samples), JSON.stringify(egress))
          tickWrites += Number(ins.changes) * (1 + secIdx)
        }
      }

      totalWrites += tickWrites
      totalReads += tickReads
      if (i > warmup) {
        if (hasEgress) {
          steadyEgressWrites += tickWrites
          steadyEgressTicks++
        } else {
          steadyPlainWrites += tickWrites
          steadyPlainTicks++
        }
      }
    }

    // Verify final read parity count before batch-10 check.
    const tableName = mode === 'table' ? 'samples' : mode === 'ring' ? 'sample_ring' : 'sample_packed'
    const finalIds = mode === 'packed'
      ? JSON.parse(db.prepare('SELECT samples FROM sample_packed WHERE k=? AND epoch=?').get('k1', 1).samples).map(x => x.id)
      : db.prepare(`SELECT id FROM ${tableName} WHERE k=? AND epoch=? ORDER BY seen DESC,started DESC,ordinal DESC,id`).all('k1', 1).map(x => x.id)
    assert.equal(finalIds.length, TELEMETRY_WINDOW)

    // Verify packed batch of 10 ticks = 1 write.
    let batch10Writes = null
    if (mode === 'packed') {
      const row = db.prepare('SELECT samples,egress FROM sample_packed WHERE k=? AND epoch=?').get('k1', 1)
      const samples = JSON.parse(row.samples)
      for (let i = 1; i <= 10; i++) {
        samples.push({ id: 'b' + i, seen: 5000 + i, started: 500, ordinal: 500 + i, payload: '{}' })
      }
      samples.sort(compareOrder)
      samples.length = TELEMETRY_WINDOW
      const upd = db.prepare('UPDATE sample_packed SET samples=?,egress=? WHERE k=? AND epoch=?')
        .run(JSON.stringify(samples), row.egress, 'k1', 1)
      batch10Writes = Number(upd.changes)
    }

    const elapsedMs = +(performance.now() - start).toFixed(2)
    db.close()
    out[mode] = {
      secondaryIndexes: secIdx,
      steadyWritesPerTick: +(steadyPlainWrites / steadyPlainTicks).toFixed(2),
      steadyWritesPerEgressTick: +(steadyEgressWrites / steadyEgressTicks).toFixed(2),
      ...(batch10Writes !== null && { batch10Writes, writesPerTickInBatch10: +(batch10Writes / 10).toFixed(2) }),
      totalWrites200Ticks: totalWrites,
      totalReads200Ticks: totalReads,
      elapsedMs,
      finalIds,
    }
  }

  assert.deepEqual(out.ring.finalIds, out.table.finalIds)
  assert.deepEqual(out.packed.finalIds, out.table.finalIds)
  for (const mode of Object.keys(out)) delete out[mode].finalIds
  return out
}

// ---------- 3. Packed Projector: 5,000 mutations + GC (delete vs epoch-drop) + R-3 ----------
function benchProjector5k() {
  const TOTAL_MUTATIONS = 5000
  const BATCH_SIZE = 100
  const NUM_BATCHES = TOTAL_MUTATIONS / BATCH_SIZE // 50 batches
  const EPOCH_MAX_BATCHES = 10 // 5 epochs of 10 batches each
  const results = {}

  for (const gcMode of ['delete', 'epoch-drop']) {
    const dir = mkdtempSync(join(tmpdir(), `pack4-${gcMode}-`))
    const dbPath = join(dir, 'writer.sqlite')
    try {
      let db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE checkpoint(id INTEGER PRIMARY KEY, ns TEXT, branch TEXT, published INTEGER);
        CREATE TABLE pruned_streams(obj TEXT PRIMARY KEY, high INTEGER NOT NULL, batches INTEGER NOT NULL) WITHOUT ROWID;
      `)
      if (gcMode === 'delete') {
        db.exec(`
          CREATE TABLE inbox(
            row INTEGER PRIMARY KEY, obj TEXT, first INTEGER, last INTEGER, payload TEXT, UNIQUE(obj,first)
          );
        `)
      } else {
        db.exec(`
          CREATE TABLE epochs(
            epoch INTEGER PRIMARY KEY, state TEXT NOT NULL,
            min_row INTEGER NOT NULL, max_row INTEGER NOT NULL,
            min_seq INTEGER NOT NULL, max_seq INTEGER NOT NULL,
            batches INTEGER NOT NULL, rows INTEGER NOT NULL
          );
        `)
      }

      const start = performance.now()
      let ingestWrites = 0, gcWrites = 0, gcDropWrites = 0, metaWrites = 0, droppedEpochs = 0
      const payload = JSON.stringify(Array.from({ length: BATCH_SIZE }, (_, i) => ({ i, data: 'x'.repeat(32) })))

      metaWrites += Number(db.prepare('INSERT INTO checkpoint VALUES(1,?,?,0)').run('test.ns', 'main').changes)

      const inboxSecIdx = gcMode === 'delete' ? countSecondaryIndexes(db, 'inbox') : 0
      let epoch = 1
      let epochBatches = 0, epMinRow = 0, epMaxRow = 0, epMinSeq = 0, epMaxSeq = 0, epRows = 0

      if (gcMode === 'epoch-drop') {
        db.exec(`CREATE TABLE inbox_e${epoch}(row INTEGER PRIMARY KEY, obj TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, payload TEXT NOT NULL)`)
        metaWrites += Number(db.prepare("INSERT INTO epochs VALUES(?, 'active', 0, 0, 0, 0, 0, 0)").run(epoch).changes)
      }

      for (let b = 0; b < NUM_BATCHES; b++) {
        const row = b + 1
        const first = b * BATCH_SIZE + 1
        const last = (b + 1) * BATCH_SIZE
        if (gcMode === 'delete') {
          const r = db.prepare('INSERT INTO inbox VALUES(?,?,?,?,?)').run(row, 'owner', first, last, payload)
          ingestWrites += Number(r.changes) * (1 + inboxSecIdx)
        } else {
          if (epochBatches >= EPOCH_MAX_BATCHES) {
            metaWrites += Number(db.prepare(
              "UPDATE epochs SET state='sealed',min_row=?,max_row=?,min_seq=?,max_seq=?,batches=?,rows=? WHERE epoch=?",
            ).run(epMinRow, epMaxRow, epMinSeq, epMaxSeq, epochBatches, epRows, epoch).changes)
            epoch++
            epochBatches = 0; epMinRow = 0; epMaxRow = 0; epMinSeq = 0; epMaxSeq = 0; epRows = 0
            db.exec(`CREATE TABLE inbox_e${epoch}(row INTEGER PRIMARY KEY, obj TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, payload TEXT NOT NULL)`)
            metaWrites += Number(db.prepare("INSERT INTO epochs VALUES(?, 'active', 0, 0, 0, 0, 0, 0)").run(epoch).changes)
          }
          const r = db.prepare(`INSERT INTO inbox_e${epoch} VALUES(?,?,?,?,?)`).run(row, 'owner', first, last, payload)
          ingestWrites += Number(r.changes) // 0 secondary indexes -> 1x!
          if (epochBatches === 0) { epMinRow = row; epMinSeq = first }
          epMaxRow = row; epMaxSeq = last; epochBatches++; epRows += BATCH_SIZE
        }
      }

      if (gcMode === 'epoch-drop' && epochBatches > 0) {
        metaWrites += Number(db.prepare(
          "UPDATE epochs SET state='sealed',min_row=?,max_row=?,min_seq=?,max_seq=?,batches=?,rows=? WHERE epoch=?",
        ).run(epMinRow, epMaxRow, epMinSeq, epMaxSeq, epochBatches, epRows, epoch).changes)
      }

      // Publish all 50 batches.
      metaWrites += Number(db.prepare('UPDATE checkpoint SET published=? WHERE id=1').run(NUM_BATCHES).changes)

      // Simulate crash + restart on real SQLite file before partial confirmation GC!
      db.close()
      db = new DatabaseSync(dbPath)

      // Partial confirmation: confirmedSeq = 2500 (drops epochs 1 & 2 = 2000 rows, MUST retain epoch 3 = 2001..3000 + 4 + 5!).
      const partialConfirmed = 2500
      if (gcMode === 'delete') {
        const rows = db.prepare('SELECT row,first,last FROM inbox WHERE last<=? ORDER BY row').all(partialConfirmed)
        assert.equal(rows.length, 25)
        gcWrites += Number(db.prepare(
          'INSERT INTO pruned_streams VALUES(?,?,?) ON CONFLICT(obj) DO UPDATE SET high=excluded.high, batches=excluded.batches',
        ).run('owner', 2500, 25).changes)
        for (const r of rows) {
          const d = db.prepare('DELETE FROM inbox WHERE row=?').run(r.row)
          gcWrites += Number(d.changes) * (1 + inboxSecIdx)
        }
        // R-3 check: rows > 2500 MUST still exist.
        assert.equal(db.prepare('SELECT min(first) AS m FROM inbox').get().m, 2501)
      } else {
        const live = db.prepare("SELECT * FROM epochs WHERE state!='dropped' ORDER BY epoch ASC").all()
        for (const ep of live) {
          if (ep.max_row > NUM_BATCHES || ep.max_seq > partialConfirmed) break
          gcWrites += Number(db.prepare(
            'INSERT INTO pruned_streams VALUES(?,?,?) ON CONFLICT(obj) DO UPDATE SET high=excluded.high, batches=pruned_streams.batches+excluded.batches',
          ).run('owner', ep.max_seq, ep.batches).changes)
          gcWrites += Number(db.prepare("UPDATE epochs SET state='dropped' WHERE epoch=?").run(ep.epoch).changes)
          const tcBefore = db.prepare('SELECT total_changes() AS tc').get().tc
          db.prepare(`DROP TABLE inbox_e${ep.epoch}`).run()
          const tcAfter = db.prepare('SELECT total_changes() AS tc').get().tc
          gcDropWrites += Number(tcAfter - tcBefore)
          droppedEpochs++
        }
        assert.equal(droppedEpochs, 2)
        assert.equal(gcDropWrites, 0)
        // R-3 check: epoch 3 (2001..3000) contains rows > 2500 and MUST NOT have been dropped!
        assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inbox_e3'").get())
        assert.equal(db.prepare('SELECT max(last) AS m FROM inbox_e3').get().m, 3000)
        assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inbox_e1'").get(), undefined)
      }

      // Restart again and confirm all 5,000 mutations!
      db.close()
      db = new DatabaseSync(dbPath)
      if (gcMode === 'delete') {
        const rest = db.prepare('SELECT row,first,last FROM inbox WHERE last<=? ORDER BY row').all(TOTAL_MUTATIONS)
        assert.equal(rest.length, 25)
        gcWrites += Number(db.prepare(
          'INSERT INTO pruned_streams VALUES(?,?,?) ON CONFLICT(obj) DO UPDATE SET high=excluded.high, batches=excluded.batches',
        ).run('owner', 5000, 50).changes)
        for (const r of rest) {
          const d = db.prepare('DELETE FROM inbox WHERE row=?').run(r.row)
          gcWrites += Number(d.changes) * (1 + inboxSecIdx)
        }
      } else {
        const live = db.prepare("SELECT * FROM epochs WHERE state!='dropped' ORDER BY epoch ASC").all()
        for (const ep of live) {
          if (ep.max_row > NUM_BATCHES || ep.max_seq > TOTAL_MUTATIONS) break
          gcWrites += Number(db.prepare(
            'INSERT INTO pruned_streams VALUES(?,?,?) ON CONFLICT(obj) DO UPDATE SET high=excluded.high, batches=pruned_streams.batches+excluded.batches',
          ).run('owner', ep.max_seq, ep.batches).changes)
          gcWrites += Number(db.prepare("UPDATE epochs SET state='dropped' WHERE epoch=?").run(ep.epoch).changes)
          const tcBefore = db.prepare('SELECT total_changes() AS tc').get().tc
          db.prepare(`DROP TABLE inbox_e${ep.epoch}`).run()
          const tcAfter = db.prepare('SELECT total_changes() AS tc').get().tc
          gcDropWrites += Number(tcAfter - tcBefore)
          droppedEpochs++
        }
        assert.equal(droppedEpochs, 5)
        assert.equal(gcDropWrites, 0)
        const remaining = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'inbox_e%'").all()
        assert.equal(remaining.length, 0)
      }

      const elapsedMs = +(performance.now() - start).toFixed(2)
      const totalWrites = ingestWrites + gcWrites + metaWrites
      db.close()
      results[gcMode] = {
        mutations: TOTAL_MUTATIONS,
        batches: NUM_BATCHES,
        ingestWrites,
        ingestWritesPerBatch: +(ingestWrites / NUM_BATCHES).toFixed(2),
        gcWrites,
        gcDropWrites,
        metaWrites,
        totalWrites,
        totalWritesPerBatch: +(totalWrites / NUM_BATCHES).toFixed(2),
        droppedEpochs,
        r3VerifiedAcrossRestarts: true,
        elapsedMs,
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  return results
}

console.log(JSON.stringify({
  node: process.version,
  metadata: benchMetadata(),
  telemetry: benchTelemetry(),
  projector5k: benchProjector5k(),
}, null, 2))
