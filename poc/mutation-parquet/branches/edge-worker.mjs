// Local-only Miniflare harness. A namespace gets one private repository DO.
import { GitBlob } from '../../../vm/gitx/packages/core/objects/blob.ts'
import { GitTree } from '../../../vm/gitx/packages/core/objects/tree.ts'
import { GitCommit } from '../../../vm/gitx/packages/core/objects/commit.ts'
import { check, digest } from '../shared.mjs'
import { checkExpected, isLabel, pointer } from './snapshot.mjs'
import { encodeSnapshot } from './git-snapshot.mjs'

export class Mirror {
  constructor(ctx, env) {
    this.sql = ctx.storage.sql
    this.ctx = ctx
    this.mirrors = env.MIRRORS
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS objects (oid TEXT PRIMARY KEY, raw BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS sources (source TEXT PRIMARY KEY, oid TEXT NOT NULL REFERENCES objects(oid));
      CREATE TABLE IF NOT EXISTS heads (ref TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES sources(source));
    `)
  }
  source(id) {
    return this.sql.exec('SELECT oid FROM sources WHERE source=?', id).toArray()[0]?.oid
  }
  head(ref) {
    return this.sql.exec('SELECT source FROM heads WHERE ref=?', ref).toArray()[0]?.source ?? null
  }
  record(ns, branch, id) {
    const get = oid => new Uint8Array(this.sql.exec('SELECT raw FROM objects WHERE oid=?', oid).one().raw)
    const commit = GitCommit.parse(get(this.source(id)))
    const tree = GitTree.parse(get(commit.tree))
    check(tree.entries.length === 1 && tree.entries[0].name === 'snapshot.json', 'Invalid Git tree')
    const p = pointer(JSON.parse(GitBlob.parse(get(tree.entries[0].sha)).toString()))
    check(p.ns === ns && p.commit === id && p.parents.length === commit.parents.length &&
      p.parents.every((x,i) => this.source(x) === commit.parents[i]), 'Pointer index mismatch')
    return { ...p, branch }
  }

  async sync(ref, p, expected, fail) {
    checkExpected(expected)
    const parents = p.parents.map(id => this.source(id))
    check(parents.every(Boolean), 'Missing parent in namespace')
    const staged = this.source(p.commit) ? null : await encodeSnapshot(p, parents)
    return this.ctx.storage.transactionSync(() => {
      // Re-check mutable state after all awaits. Source mappings and objects are append-only.
      const current = this.head(ref)
      let oid = this.source(p.commit)
      if (oid) {
        const known = this.record(p.ns, p.branch, p.commit)
        check(JSON.stringify(known) === JSON.stringify(p), 'Conflicting source commit')
        if (current === p.commit) return { oid, ref, changed: false }
      }
      check(current === expected, 'Divergent branch head')
      check(!current || p.parents[0] === current, 'First parent must be current head')
      if (!oid) {
        for (const { oid: key, bytes } of staged.objects) {
          this.sql.exec('INSERT OR IGNORE INTO objects VALUES (?, ?)', key, bytes.buffer)
          check(this.sql.exec('SELECT raw = ? AS same FROM objects WHERE oid=?', bytes.buffer, key).one().same,
            'Git object collision')
        }
        oid = staged.oid
        this.sql.exec('INSERT INTO sources VALUES (?, ?)', p.commit, oid)
      }
      this.sql.exec('INSERT INTO heads VALUES (?, ?) ON CONFLICT(ref) DO UPDATE SET source=excluded.source', ref, p.commit)
      if (fail) throw Error('Injected after ref update')
      return { oid, ref, changed: true }
    })
  }

  // Test-only export of a tiny fixture for independent offline Git verification.
  dump() {
    const query = sql => {
      const rows = this.sql.exec(sql + ' LIMIT 257').toArray()
      check(rows.length <= 256, 'Test export limit')
      return rows
    }
    return { objects: query('SELECT oid,hex(raw) AS raw FROM objects ORDER BY oid'),
      sources: query('SELECT source,oid FROM sources ORDER BY source'),
      refs: query('SELECT ref,source,oid FROM heads JOIN sources USING (source) ORDER BY ref') }
  }

  async fetch(request) {
    try {
      const { op, ns, branch, record, expected, fail } = await request.json()
      check(isLabel(ns), 'Invalid namespace')
      const repo = await digest(ns)
      check(this.ctx.id.equals(this.mirrors.idFromName(repo)), 'Wrong repository')
      if (op === 'dump') return Response.json(this.dump())
      check(isLabel(branch), 'Invalid branch')
      const ref = 'refs/heads/snapshots/' + repo + '/' + await digest(branch)
      if (op === 'read') {
        const id = this.head(ref)
        return Response.json(id && this.record(ns, branch, id))
      }
      check(op === 'sync' && record.ns === ns && record.branch === branch, 'Invalid scope')
      return Response.json(await this.sync(ref, pointer(record), expected, fail))
    } catch (error) {
      return new Response(error.message, { status: 409 })
    }
  }
}

// Only the test harness can access the DO binding. No public routes.
export default { fetch: () => new Response(null, { status: 404 }) }
