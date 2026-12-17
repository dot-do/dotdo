// Local-only Miniflare harness. A namespace gets one private repository DO.
import { GitBlob } from '../../../vm/gitx/packages/core/objects/blob.ts'
import { GitTree } from '../../../vm/gitx/packages/core/objects/tree.ts'
import { GitCommit } from '../../../vm/gitx/packages/core/objects/commit.ts'
import { check, digest } from '../shared.mjs'

const identity = { name: 'Snapshot mirror', email: 'mirror@invalid.example', timestamp: 1700000000, timezone: '+0000' }
const label = x => typeof x === 'string' && x.length > 0 && x.length <= 2048 && x.isWellFormed() && !x.includes('\0')
const hash = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)
function pointer({ version, ns, branch, commit, parents, tree }) {
  check(version === 1 && label(ns) && label(branch) && hash(commit) && hash(tree), 'Invalid pointer')
  check(Array.isArray(parents) && parents.length <= 2 && parents.every(hash) &&
    new Set(parents).size === parents.length && !parents.includes(commit), 'Invalid parents')
  return { version, ns, branch, commit, parents, tree }
}

// Web Crypto is asynchronous. Prepare the tiny object set in memory before entering transactionSync.
async function encode(p, parents) {
  const objects = []
  async function add(obj) {
    const oid = await obj.hash()
    objects.push([oid, obj.serialize().buffer])
    return oid
  }
  const blob = await add(GitBlob.fromString(JSON.stringify(p) + '\n'))
  const tree = await add(new GitTree([{ name: 'snapshot.json', mode: '100644', sha: blob }]))
  const oid = await add(new GitCommit({ tree, parents, author: identity, committer: identity,
    message: 'Snapshot ' + p.commit + '\n' }))
  return { objects, oid }
}

export class Mirror {
  constructor(ctx, env) {
    this.storage = ctx.storage
    this.sql = ctx.storage.sql
    this.ctx = ctx
    this.env = env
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
    check(expected === null || hash(expected), 'Expected prior digest or null')
    const parents = p.parents.map(id => this.source(id))
    check(parents.every(Boolean), 'Missing parent in namespace')
    const staged = this.source(p.commit) ? null : await encode(p, parents)
    return this.storage.transactionSync(() => {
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
        for (const [key, data] of staged.objects) {
          this.sql.exec('INSERT OR IGNORE INTO objects VALUES (?, ?)', key, data)
          check(this.sql.exec('SELECT raw = ? AS same FROM objects WHERE oid=?', data, key).one().same,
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
      check(label(ns), 'Invalid namespace')
      const repo = await digest(ns)
      check(this.ctx.id.equals(this.env.MIRRORS.idFromName(repo)), 'Wrong repository')
      if (op === 'dump') return Response.json(this.dump())
      check(label(branch), 'Invalid branch')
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
