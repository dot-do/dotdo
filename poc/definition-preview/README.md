# One read-only definition preview

[The document adapter](document.mjs) accepts an operator-provided MDXLD parser and MDXE Gherkin compiler. It validates the bound namespace and lowers one `Business` or `DigitalObject` document to this adapter. The document can supply data and examples. It never supplies executable code, authority or a verdict.

From the parent of the local checkouts, set `MDX_WORKSPACE` to the built MDX workspace with `mdxe/gherkin`. Run `node dotdo/poc/definition-preview/serve.mjs platform/github/fixtures/homes.mdx homes.test 4318` to start the read-only local server. Open [the application](http://127.0.0.1:4318/app). This is the first portable document path under dotdo. Existing MDXE execution and deployment commands are unchanged.

An operator supplies a synthetic JSON snapshot for Test. This experiment starts after a definition has been reduced to a listing. The two allowed `kind` values record its origin. Both use the same lookup function. The adapter does no compilation, business generation, hosting, storage, charging or deployment. It never imports code from the definition.

## Rebuild from clean checkouts

Start in the parent of the `mdx.org.ai`, `primitives.org.ai` and `dotdo` checkouts of `codex/preview-runtime-20261217`. For repeat runs, select the same reviewed commit in each repository. The pilot uses Node 22.23.3 and the pnpm version in each workspace's `packageManager` field. Build MDXE with its workspace dependencies so the declaration build can resolve the other packages.

```sh
cd mdx.org.ai
pnpm --filter mdx.org.ai --filter 'mdxe...' install --frozen-lockfile
pnpm --filter 'mdxe...' --workspace-concurrency=1 run build
pnpm --filter mdxld test
pnpm --filter mdxe test -- tests/gherkin.test.ts tests/gherkin-cli.test.ts src/cli/orient.test.ts
export MDX_WORKSPACE="$PWD"

cd ../dotdo/poc/definition-preview
node --test index.test.mjs runtime.test.mjs
node runtime.mjs
```

For independent local replay, build GraphDL separately in the primitives checkout. The preview bundle has no dependency on this verifier.

```sh
cd ../../../primitives.org.ai
pnpm --filter primitives --filter 'digital-specs...' install --frozen-lockfile
pnpm --filter @graphdl/core run build
pnpm --filter @graphdl/core test -- test/behavior.test.ts test/declarations.test.ts
pnpm --filter digital-specs test
```

## Build once and run the same bytes

From this directory with Node 22.19+ and a trusted, built `MDX_WORKSPACE`, use [the runtime adapter](runtime.mjs). It uses the esbuild installation declared by MDXE to create one self-contained ES module. The bundle contains MDXLD parsing, MDXE Gherkin compilation, their executable dependencies, the document adapter and the seven preview surfaces. The SHA-256 digest covers the exact executable bytes. The fixture, preview state, hosting software, JavaScript engine and verification policy have separate identities.

```sh
node --test index.test.mjs
node --test runtime.test.mjs
artifact_dir="$(mktemp -d)"
node runtime.mjs "$artifact_dir/runtime.bundle"
```

The last command prints a digest and writes the bundle to a new file. Omit the output path to print only the digest. With no `MDX_WORKSPACE`, tests requiring built tools skip. The full suite checks a relocated build, a modified parser dependency, a plain Node process with only the launcher and artifact, and both document kinds.

For local iteration, call `await loadPreviewRuntime({ mdxWorkspace })` once at startup. Pass `expectedRuntimeDigest` to check a known pin. For portable reuse, deliver the artifact to the host and supply a separately approved pin. The following path requires no build tools or source checkout.

```js
import { readFileSync } from 'node:fs'
import { loadPreviewRuntime } from './runtime.mjs'

const { compile, runtimeDigest } = await loadPreviewRuntime({
  bundle: readFileSync(process.env.PREVIEW_RUNTIME_BUNDLE),
  expectedRuntimeDigest: process.env.PREVIEW_RUNTIME_SHA256,
})
const preview = compile(source, { uri: 'homes.mdx', namespace: 'homes.test' })
```

The launcher checks the bytes before importing them. A missing or mismatched artifact pin stops the run. Use an operator-controlled pin and trusted launcher. A hash supplied by the document author cannot independently authorize a runtime. The local build path executes the operator's esbuild installation, so keep the toolchain out of the candidate checkout.

The server accepts the same two environment variables. Set `PREVIEW_RUNTIME_BUNDLE` to the artifact path and `PREVIEW_RUNTIME_SHA256` to the approved digest, then run `node serve.mjs <document> homes.test 4318`. It reports both source and runtime digests. Each request uses the loaded snapshot.

## Direct JSON adapter

The adapter itself uses Web Request and Response APIs. The tests exercise the generated clients in process without a server.

```js
import { createPreview } from './index.mjs'

const preview = createPreview({
  kind: 'digital-objects',
  name: 'Homes',
  noun: 'Listing',
  rows: [{ id: 'demo-mls:701', listPrice: 319000 }],
})
const request = new Request('https://local.test/listings/demo-mls%3A701')
console.log(await (await preview.fetch(request)).json())
```

A host can pass `kind: 'business-as-code'` with the same fields. Only `Listing` is supported. A single synthetic row must include a source-qualified `demo-…:…` ID and either an integer `listPrice` with optional `city` and `currency`, or a `title` with optional `applyUrl`. Extra fields are rejected. Create a new preview for each edition. An empty `rows` array models absence. The caller makes that decision and provides public test data only.

| Surface | How to use it |
| --- | --- |
| `/`, `/app`, `/docs` | Follow the example or enter the source-qualified ID in the lookup form. |
| `GET /listings/{id}` | URL-encode the ID. The result is the row or HTTP 404. |
| `POST /mcp` | Send a JSON-RPC `tools/call` for `listings_get` with `{ "id": "demo-mls:701" }` as arguments. Missing rows return a tool error. Only this call is implemented. |
| `GET /sdk.mjs` | Save the module and call `getListing(origin, id)`. A missing row returns `null`. |
| `GET /cli.mjs` | Save the standalone module and run `node cli.mjs <origin> <id>` against the host serving the preview. A missing row prints `null` and exits 1. |

A local compatibility check can give the preview’s `fetch` to api.qa’s `gradePinned` for each of the six `examples/listings.profiles.json` snapshots. The acceptance owner supplies the pinned expectations separately. Local checks establish only the behavior of those synthetic snapshots. They do not establish expiry scheduling, real source access or release approval.
