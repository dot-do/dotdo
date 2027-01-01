# Publishing, mounting and versioning Console

[Review](README.md) · [Proposed interface](interface.md) · [Local routing check](assets.probe.mjs)

## Make the application static

Console currently runs a [private Next.js application](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/package.json#L1-L28). The [layout](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/app/%28console%29/layout.tsx#L230-L272) reads the current viewer and settings, [sessions use cookies](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/shared/shell/session.ts#L1-L35), and [table routes](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/app/api/tables/%5Bworkspace%5D/%5Btable%5D/route.ts#L9-L26) process requests and writes. Main has 100 route files, including 36 explicit POST handlers. Changing the build flag cannot preserve this behavior. [Next.js static export limits](https://nextjs.org/docs/app/guides/static-exports#unsupported-features) exclude request-dependent handlers and cookies.

Create a browser entry in Console alongside the existing app. A small React build with a client router, using Vite for example, can emit plain files. The existing Next app remains a reference and demo until feature parity is demonstrated. Avoid a wholesale conversion before the first end-to-end read.

1. Extract the data table, record inspector, evidence display, states and presentation schemas. Inject navigation, links, client and base path. [ConsoleTable](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/shared/ui/console-table.tsx#L38-L39) and [Button](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/shared/ui/button.tsx#L1-L5) import Next directly. Twelve of the eighteen non-test TypeScript files under main's `objects/` import Next modules. [Objects requests](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/objects/frame.tsx#L12-L25) assume root `/api`.
2. Move server-computed menus, viewer, target and permissions into bootstrap and describe. Keep sample users, `scenarios/`, reference galleries, the sandbox, fixtures and private adapter imports unreachable from the embedded entry. Test the emitted dependency graph and contents. Lazy-load optional panels. Use external scripts, local fonts and a scoped theme.
3. Publish a versioned bundle such as `@dotdo/console-assets` with an allowlisted file manifest, release ID, package version, source SHA, asset digests, compatible API majors, required capabilities, entry paths and notices. The package name is proposed. Keep published UI code separate from the small host routing module. Verify integrity in CI and pin the exact release in each host build. No runtime npm or remote script lookup.
4. Ship the compiled application as a unit. Check the [AffectUI inventory](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/shared/ui/AFFECTUI.md), applicable seat and distribution terms, source notices and fonts before making any package public. The [vendor's commercial project terms](https://www.affectui.com/pricing) alone do not establish what the team's purchased license permits for redistributable source. Exclude component sources, untouched references and public source maps until reviewed.

## Choose where the bytes live

| Option | Benefit | Cost and use |
| --- | --- | --- |
| **One directory in the existing Worker** | No extra service per object. Deterministic self-host build and works locally. Public immutable assets can bypass Worker execution. | Host builds must include each supported release. Use this first. dotdo main already has [a distribution precedent](https://github.com/dot-do/dotdo/blob/b13d63f8d5f7a59ed4afd71d6e83b3f304fa2c0d/package.json#L121-L145). Narrow the [global fallback](https://github.com/dot-do/dotdo/blob/b13d63f8d5f7a59ed4afd71d6e83b3f304fa2c0d/do/app.ts#L76-L96) to the Console mount. |
| **Shared private Static Assets service** | Managed Workers fetch the exact same release through a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/). A host can switch to pre-staged versions without rebuilding each app. | Needs service capacity, a trusted proxy, availability monitoring and fleet-wide retention. Forward fresh, allowlisted asset requests without viewer credentials. Keep data in the host. Useful for many independent managed Worker deployments. |
| **Separate trusted Console host** | Protects privileged sessions from tenant HTML and scripts. Supports multiple applications and delegated workspaces. | Requires trusted target discovery and server-to-server identity propagation. It can use either asset strategy above. Link from an untrusted host to this origin. |
| Full Next runtime | Preserves server rendering during migration. | Still requires server handlers, authorization and replacement of fixtures. Useful for the existing demo or a separate managed app. |
| One deployment or copy per instance | Allows bespoke builds. | Multiplies upgrades, cache invalidations and operational work. Reserve custom behavior for declared metadata and safe extensions. |

The [Platform private rehearsal](https://github.com/dot-do/platform/blob/16d206117cdb9115feb8753c3f69686433f7466d/edge/pool/REHEARSAL.md#L3-L22) verified 399 resources from a shared script-free asset service in an isolated Test account and removed it. It also reported a full service allocation at that time. Treat this as prior feasibility evidence. Check capacity before relying on a new service. The [pool design](https://github.com/dot-do/platform/blob/16d206117cdb9115feb8753c3f69686433f7466d/edge/pool/README.md) deals with marketing files and has a different trust policy from an authenticated app.

## Host routing

```text
Browser → trusted entry Worker
  /_console                      → authorized landing or target selector
  /_console/i/<target>/data      → selected static shell for an allowed UI route
  /_console/assets/<build>/…     → immutable JS, CSS, fonts and icons
  /_console/api/v1/<target>/…    → verified caller → adapter → object or owning service
  everything outside the mount   → original application router
```

[A Worker has one configured asset collection](https://developers.cloudflare.com/workers/static-assets/binding/). For an existing asset host, merge into its build output and fail on collisions, incompatible routing or header policies. Never replace unrelated files or silently capture the host's routes. The following fragment illustrates a compatible host whose assets use exact paths. Preserve pre-existing behavior on other hosts or use a separate service.

```json
{
  "assets": {
    "directory": "./dist/public",
    "binding": "ASSETS",
    "html_handling": "none",
    "not_found_handling": "none",
    "run_worker_first": ["/_console", "/_console/*", "!/_console/assets/*"]
  }
}
```

- **Route before DO dispatch.** Match path segments, normalize once and reject ambiguous paths. Resolve registered hosts and targets before obtaining a stub. Route API requests before document navigation. The negative pattern allows only public release assets to take the fast path. For private assets remove it and authorize the bytes too. Preserve the host's existing Worker-first rules.
- **Serve documents deliberately.** Accept GET/HEAD on recognized screen routes. Internally request the manifest's fixed shell path through `env.ASSETS.fetch` using a fresh request. Deny direct shell storage paths. Reject missing or redirected shell responses with 503. Unknown API routes return JSON errors. Missing chunks return 404. Never serve index HTML for an API, asset or unrelated host miss. [Worker routing](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/) and [SPA fallback behavior](https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/) explain why the distinction matters.
- **Separate cached content from private data.** Content-hashed public files can use `public, max-age=31536000, immutable`. Send `private, no-store` on shell, bootstrap, API, denial and error responses. Apply headers explicitly on Worker-generated responses because [asset header rules](https://developers.cloudflare.com/workers/static-assets/headers/) do not apply there. Measure script invocations separately from direct [asset requests](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/).
- **Protect the origin.** Paths on one host [share an origin](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy). Customer scripts, user-controlled HTML and service workers must not share the privileged origin. Use host-only secure HttpOnly sessions, restrictive SameSite, strict origin checks and CSRF protection for mutations. Block arbitrary framing, restrict scripts and network destinations with CSP, and disable cross-origin credential sharing by default. Reauthorize every operation, deny by default and never store privileged tokens in browser storage. See [OWASP authorization](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) and [CSRF guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html).
- **Bound costs.** Serve files without object calls. Avoid one lookup per menu item. Fetch panels on demand, cancel abandoned work and budget query bytes, owner fan-out and polling per caller. Track release, API major, request ID, latency, asset misses, denials, conflicts and projection lag without record contents, credentials or sensitive filters.

## Five independent version decisions

| Identity | How to select it | What must stay stable |
| --- | --- | --- |
| Console build | Exact manifest digest plus human-readable SemVer. Use an explicit authorized pin, then host default. Release channels resolve to pins before rollout. | Every shell references only its own immutable JS, chunks, CSS and fonts. Never give a URL parameter authority to load arbitrary code. |
| Worker deployment | Cloudflare version and deployment configuration. | Each version serving traffic must have the needed files and compatible adapter. Keep this distinct from a Console selection. |
| Interface | API major in path, additive changes within a major, feature negotiation for optional behavior. | The host verifies build compatibility before serving a shell. Each request from an old tab uses its supported major. Disabled, revoked or incompatible builds fail safely with reload guidance. A build identifier is never authorization. |
| Target and application release | Logical target plus environment, branch, variant, definition revision and optional exact deployed release. | Pin the selection for a request. Copied links preserve explicit targets. Recheck current permission. A missing selection stays unavailable. This follows the [release-read draft](https://github.com/dot-do/specs/blob/2449dede0472777ac9a4cdb83e85a4ae96f1031a/integration/release-read.md#L7-L46). |
| Record and query state | Owner revision token for commands, published snapshot for consistent lists and links, receipt for minimum freshness. | Keep these tokens separate. A UI pin cannot restore data, move a branch or suppress a stale-write check. |

**Suggested compatibility policy.** Support the current and previous UI builds during rollout plus every explicit supported pin. For a breaking interface change, deploy the new major alongside the old one, migrate pins, verify use has drained, then retire the old major. Define a maximum stale-tab window before garbage collection. On expiry refuse writes, preserve safe context, offer one explicit reload and reconcile unknown outcomes. Never silently upgrade a pinned target or automatically repeat a non-idempotent action.

### Rollout and rollback

1. **Stage** a release containing both A and B and a compatible adapter. Keep selecting A. Verify every entry against the manifest through the actual serving path. Ensure every Worker version that can serve the rollout includes both asset sets. The files of both releases stay immutable. The selector is independently changeable.
2. **Canary** B for specific Test targets, then a stable small cohort. Bind the selector to a trusted target mapping or host configuration, with expected-predecessor checks and an audit trail. When no dynamic control exists, deploy a second configuration with the same union of files. Never depend on independent per-request traffic percentages for compatibility.
3. **Observe** missing chunks, API incompatibility, bootstrap failures, permission failures and edit conflicts by build. Keep old tabs on their loaded code while it remains supported. Refresh discovery when grants or schema change. Clear protected views on logout, target change or revocation.
4. **Roll back** the selector to A while continuing to serve B's files and compatible interface. Disable unsafe operations immediately if needed. Do not roll back a Worker containing unrelated migrations just to switch UI. Cloudflare documents both [version skew](https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/) and [rollback constraints](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/).
5. **Retire** files after checking supported pins, active deployments, tab lifetime, rollback obligations and storage limits. A missing chunk should offer recovery once, never a loop or a substitution from another build. Keep a compatible emergency release and a server-side way to disable the mount.

## Local evidence

The [probe](assets.probe.mjs) uses Miniflare 4.20260714.0, two synthetic hosts, staged A and B files, and a simulated release selector. It opens a shell at each step, extracts the lazy module URL and re-requests **every previously issued URL** after each switch.

| Step | Host one | Host two | Older tab assets |
| --- | --- | --- | --- |
| Initial | A | A | A loaded |
| Canary | B | A | A and B loaded |
| Rollback | A | A | A, B and A loaded |

All steps passed. Also checked HEAD, a rejected POST, an API path shadowed by a static file, a wrong target, missing chunks, denied internal shell paths, an unknown route, a neighboring prefix and unrelated host traffic. The test uses synthetic selectors and HTML. It does not include login, actual Console bundles, a browser, DO calls or distributed Cloudflare propagation.

To repeat, pass the path to the [v4 runtime](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/packages/runtime/package.json) with its dependencies installed. No platform credentials or Wrangler are used.

```sh
node reviews/console/assets.probe.mjs /path/to/dotdo-v4/packages/runtime
```

Before release, repeat with real build manifests and verify nested dynamic imports, content types, compression, cache headers, CSP, existing host rewrites, existing service workers, direct storage path denials and a real two-origin session. Exercise old and new clients against both supported API versions, revocation, expired pins, failed asset staging and rollback during an outstanding change.
