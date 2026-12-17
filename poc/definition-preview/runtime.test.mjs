import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { buildPreviewBundle, loadPreviewRuntime } from './runtime.mjs'

const mdxWorkspace = process.env.MDX_WORKSPACE
const integration = { skip: !mdxWorkspace && 'Set MDX_WORKSPACE to a built MDX checkout' }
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
  await assert.rejects(loadPreviewRuntime({ mdxWorkspace: '.', expectedRuntimeDigest: '' }), /SHA-256 runtime pin/)
  await assert.rejects(loadPreviewRuntime(), /mdxWorkspace/)
})

test('the same pinned compiler reads both kinds of document and preserves scenarios', integration, async () => {
  const { runtimeDigest, bundle } = await buildPreviewBundle({ mdxWorkspace })
  const runtime = await loadPreviewRuntime({ mdxWorkspace, expectedRuntimeDigest: runtimeDigest })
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
  const { runtimeDigest, bundle } = await buildPreviewBundle({ mdxWorkspace })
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
  const { runtimeDigest } = await buildPreviewBundle({ mdxWorkspace })
  const config = { mdxWorkspace: copy, expectedRuntimeDigest: runtimeDigest }
  assert.equal((await loadPreviewRuntime(config)).runtimeDigest, runtimeDigest)
  const dist = join(copy, 'packages/mdxld/dist')
  const chunk = readdirSync(dist).find(name =>
    name.startsWith('chunk-') && name.endsWith('.js') && readFileSync(join(dist, name), 'utf8').includes('parseYaml('))
  assert.ok(chunk, 'expected the MDXLD parser chunk')
  appendFileSync(join(dist, chunk), '\nthrow Error("changed compiler should not execute")\n')
  await assert.rejects(loadPreviewRuntime(config), /digest mismatch/)
})
