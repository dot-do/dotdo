// Node adapter for the local build and Test runner. Only the operator supplies
// tool paths and trusted pins. No business document enters the bundle.
import { hash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

function artifact(bytes) {
  // Own the bytes so a caller can't change them between verification and import.
  const bundle = Buffer.from(bytes)
  return { bundle, runtimeDigest: hash('sha256', bundle) }
}

/** Bundle the executable dependency closure, including the actual MDX dist chunks. */
export async function buildPreviewBundle({ mdxWorkspace } = {}) {
  if (typeof mdxWorkspace !== 'string' || !mdxWorkspace.trim()) {
    throw Error('Supply mdxWorkspace pointing to a trusted build of mdx.org.ai')
  }
  const packages = resolve(mdxWorkspace, 'packages')
  // esbuild is a dependency of the selected MDXE toolchain. Consumers of a
  // prebuilt artifact don't need MDXE, esbuild or a checkout of either project.
  const { build } = createRequire(resolve(packages, 'mdxe/package.json'))('esbuild')
  const { outputFiles, metafile } = await build({
    stdin: {
      contents: [
        'export { parse } from "./mdxld/dist/index.js"',
        'export { compileGherkin } from "./mdxe/dist/gherkin.js"',
        'export { prepareDocument } from ' + JSON.stringify(resolve(import.meta.dirname, 'document.mjs')),
      ].join('\n'),
      resolveDir: packages,
    },
    // Strip source paths and comments so changing the checkout location
    // doesn't change the bytes. Hash exactly the code we'll execute.
    bundle: true, platform: 'node', format: 'esm', target: 'es2022', mainFields: ['module', 'main'],
    minify: true, legalComments: 'none', tsconfigRaw: {}, write: false, metafile: true,
  })
  if (outputFiles.length !== 1 || Object.values(metafile.outputs).some(out => out.imports.length)) {
    throw Error('Expected one self-contained preview module')
  }
  return artifact(outputFiles[0].contents)
}

/** Development can build from trusted tools. A supplied artifact always needs a separate pin. */
export async function loadPreviewRuntime({ mdxWorkspace, bundle, expectedRuntimeDigest } = {}) {
  if (bundle !== undefined && mdxWorkspace !== undefined) throw Error('Select one preview runtime source')
  if (bundle !== undefined || expectedRuntimeDigest !== undefined) {
    if (typeof expectedRuntimeDigest !== 'string' || !/^[0-9a-f]{64}$/.test(expectedRuntimeDigest)) {
      throw Error('Expected a SHA-256 runtime pin')
    }
  }
  if (bundle !== undefined && !(bundle instanceof Uint8Array)) throw Error('Expected preview bundle bytes')
  const { bundle: bytes, runtimeDigest } = bundle === undefined
    ? await buildPreviewBundle({ mdxWorkspace })
    : artifact(bundle)
  if (expectedRuntimeDigest !== undefined && runtimeDigest !== expectedRuntimeDigest) {
    throw Error('Preview runtime digest mismatch')
  }
  // Import the same bytes just hashed. There is no second read from a path.
  const { prepareDocument, parse, compileGherkin } = await import('data:text/javascript;base64,' + bytes.toString('base64'))
  if (![prepareDocument, parse, compileGherkin].every(value => typeof value === 'function')) {
    throw Error('Incomplete preview runtime')
  }
  return Object.freeze({
    runtimeDigest, parse, compileGherkin,
    compile(source, { uri, namespace }) {
      return prepareDocument(source, { uri, namespace, parse, compileGherkin })
    },
  })
}

if (import.meta.main) {
  const output = process.argv[2]
  const { bundle, runtimeDigest } = await buildPreviewBundle({ mdxWorkspace: process.env.MDX_WORKSPACE })
  if (output) writeFileSync(output, bundle, { flag: 'wx' })
  console.log(runtimeDigest)
}
