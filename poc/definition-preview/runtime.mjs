// Node adapter for the local build and Test runner. Only the operator supplies
// tool paths and trusted pins. No business document enters the bundle.
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** Bundle the executable dependency closure, including the actual MDX dist chunks. */
export async function buildPreviewBundle({ mdxWorkspace } = {}) {
  if (typeof mdxWorkspace !== 'string' || !mdxWorkspace.trim()) {
    throw Error('Supply mdxWorkspace pointing to a trusted build of mdx.org.ai')
  }
  const packages = resolve(mdxWorkspace, 'packages')
  const adapter = fileURLToPath(new URL('./document.mjs', import.meta.url))
  // esbuild is a dependency of the selected MDXE toolchain. Consumers of a
  // prebuilt artifact don't need MDXE, esbuild or a checkout of either project.
  const { build } = createRequire(resolve(packages, 'mdxe/package.json'))('esbuild')
  const { outputFiles, metafile } = await build({
    stdin: {
      contents: [
        'export { parse } from "preview-parser"',
        'export { compileGherkin } from "preview-compiler"',
        'export { prepareDocument } from "preview-adapter"',
      ].join('\n'),
      resolveDir: packages,
    },
    alias: {
      'preview-parser': resolve(packages, 'mdxld/dist/index.js'),
      'preview-compiler': resolve(packages, 'mdxe/dist/gherkin.js'),
      'preview-adapter': adapter,
    },
    // Strip source paths and comments so changing the checkout location
    // doesn't change the bytes. Hash exactly the code we'll execute.
    bundle: true, platform: 'node', format: 'esm', target: 'es2022', mainFields: ['module', 'main'],
    minify: true, legalComments: 'none', tsconfigRaw: {}, write: false, metafile: true,
  })
  if (outputFiles.length !== 1 || Object.values(metafile.outputs).some(out => out.imports.length)) {
    throw Error('Expected one self-contained preview module')
  }
  const bundle = outputFiles[0].contents
  return { bundle, runtimeDigest: sha256(bundle) }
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
  const bytes = Buffer.from(bundle ?? (await buildPreviewBundle({ mdxWorkspace })).bundle)
  const runtimeDigest = sha256(bytes)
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

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const output = process.argv[2]
  const { bundle, runtimeDigest } = await buildPreviewBundle({ mdxWorkspace: process.env.MDX_WORKSPACE })
  if (output) writeFileSync(output, bundle, { flag: 'wx' })
  console.log(runtimeDigest)
}
