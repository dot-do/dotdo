import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { buildPreviewBundle, loadPreviewRuntime } from './runtime.mjs'

const mdxWorkspace = process.env.MDX_WORKSPACE
const integration = { skip: !mdxWorkspace && 'Set MDX_WORKSPACE to a built MDX checkout' }
const built = mdxWorkspace && await buildPreviewBundle({ mdxWorkspace })
const options = { namespace: 'homes.test', uri: 'homes.mdx' }
const source = `---
$id: https://homes.test
$type: Business
name: Homes
noun: Listing
rows:
  - id: demo-mls:701
    listPrice: 319000
---

{throw Error('Never evaluate a document as code')}

~~~gherkin
@vocabulary(listings:1)
Feature: Homes
  @warn
  Scenario: Correction
    Then HTTP returns 200 with that ID and price 319000
~~~`

function temporaryDirectory(t) {
  const path = mkdtempSync(join(tmpdir(), 'dotdo-compiler-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('pinned bytes are checked before import and the caller must select one source', async () => {
  const bundle = Buffer.from('throw Error("should never execute")')
  await assert.rejects(loadPreviewRuntime({ bundle }), /SHA-256 runtime pin/)
  await assert.rejects(loadPreviewRuntime({ bundle, expectedRuntimeDigest: 'a'.repeat(64) }), /digest mismatch/)
  await assert.rejects(loadPreviewRuntime({ bundle, mdxWorkspace: '.' }), /one preview runtime source/)
  await assert.rejects(loadPreviewRuntime({ bundle: 'text', expectedRuntimeDigest: 'a'.repeat(64) }), /bundle bytes/)
  await assert.rejects(loadPreviewRuntime({ mdxWorkspace: '.', expectedRuntimeDigest: '' }), /SHA-256 runtime pin/)
  await assert.rejects(loadPreviewRuntime(), /mdxWorkspace/)
})

test('the local server honors preview methods and limits bodies', { ...integration, timeout: 10000 }, async t => {
  const cwd = temporaryDirectory(t)
  writeFileSync(join(cwd, options.uri), source)
  writeFileSync(join(cwd, 'runtime.bundle'), built.bundle)
  const child = fork(new URL('./serve.mjs', import.meta.url), [options.uri, options.namespace, '0'], {
    cwd, env: { PREVIEW_RUNTIME_BUNDLE: 'runtime.bundle', PREVIEW_RUNTIME_SHA256: built.runtimeDigest },
  })
  t.after(() => child.kill())
  const { origin, runtimeDigest } = await new Promise((resolve, reject) => {
    child.once('message', resolve)
    child.once('error', reject)
    child.once('exit', code => reject(Error('Preview exited with ' + code)))
  })
  assert.equal(runtimeDigest, built.runtimeDigest)
  for (const [path, method, allow] of [['/listings/demo-mls%3A701', 'PUT', 'GET'], ['/mcp', 'GET', 'POST']]) {
    const response = await fetch(origin + path, { method })
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), allow)
  }
  const oversized = await fetch(origin + '/mcp', { method: 'POST', body: 'x'.repeat(16385) })
  assert.equal(oversized.status, 413)
})

test('the same pinned compiler reads both kinds of document and preserves scenarios', integration, async () => {
  const { runtimeDigest, bundle } = built
  const runtime = await loadPreviewRuntime({ bundle, expectedRuntimeDigest: runtimeDigest })
  assert.equal(runtimeDigest, createHash('sha256').update(bundle).digest('hex'))
  assert.equal(runtime.runtimeDigest, runtimeDigest)
  assert.equal(runtime.parse(source).data.rows[0].id, 'demo-mls:701')
  const [entry] = runtime.compileGherkin(source, options).cases
  assert.equal(entry.name, 'Correction')
  assert.ok(entry.tags.includes('@warn'))
  for (const type of ['Business', 'DigitalObject']) {
    const preview = runtime.compile(source.replace('Business', type), options)
    assert.equal(preview.caseCount, 1)
    assert.equal(preview.surfaces.length, 7)
    const result = await preview.fetch(new Request('https://homes.test/listings/demo-mls%3A701'))
    assert.deepEqual(await result.json(), { id: 'demo-mls:701', listPrice: 319000 })
  }
  assert.throws(() => runtime.compile(source, { ...options, namespace: 'jobs.test' }), /namespace/)
})

test('a prebuilt preview runs in a fresh process with only the launcher and bundle', integration, async t => {
  const cwd = temporaryDirectory(t)
  const { runtimeDigest, bundle } = built
  cpSync(new URL('./runtime.mjs', import.meta.url), join(cwd, 'runtime.mjs'))
  writeFileSync(join(cwd, 'runtime.bundle'), bundle)
  const script = `
    import { readFileSync } from 'node:fs'
    import { loadPreviewRuntime } from './runtime.mjs'
    const { compile } = await loadPreviewRuntime({
      bundle: readFileSync('runtime.bundle'), expectedRuntimeDigest: '${runtimeDigest}',
    })
    const preview = compile(${JSON.stringify(source)}, ${JSON.stringify(options)})
    console.log((await preview.fetch(new Request('https://homes.test/listings/demo-mls%3A701'))).status)
  `
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd, env: {}, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr.slice(-1000))
  assert.equal(run.stdout.trim(), '200')
})

test('a relocated build is identical and a changed import invalidates the pin', integration, async t => {
  const copy = temporaryDirectory(t)
  for (const dir of ['packages/mdxe', 'packages/mdxld']) {
    const target = join(copy, dir)
    mkdirSync(target, { recursive: true })
    for (const file of ['dist', 'package.json']) {
      cpSync(join(mdxWorkspace, dir, file), join(target, file), { recursive: true })
    }
    symlinkSync(resolve(mdxWorkspace, dir, 'node_modules'), join(target, 'node_modules'), 'dir')
  }
  symlinkSync(resolve(mdxWorkspace, 'node_modules'), join(copy, 'node_modules'), 'dir')
  const relocated = await loadPreviewRuntime({ mdxWorkspace: copy, expectedRuntimeDigest: built.runtimeDigest })
  assert.equal(relocated.runtimeDigest, built.runtimeDigest)

  // Pin the re-export and mutate only its dependency. This also works when
  // the parser is distributed in one file or the bundler changes chunk names.
  const dist = join(copy, 'packages/mdxld/dist')
  const parser = join(dist, 'preview-parser.js')
  renameSync(join(dist, 'index.js'), parser)
  writeFileSync(join(dist, 'index.js'), 'export { parse } from "./preview-parser.js"\n')
  const { runtimeDigest } = await buildPreviewBundle({ mdxWorkspace: copy })
  appendFileSync(parser, '\nthrow Error("changed compiler should not execute")\n')
  await assert.rejects(loadPreviewRuntime({ mdxWorkspace: copy, expectedRuntimeDigest: runtimeDigest }), /digest mismatch/)
})
