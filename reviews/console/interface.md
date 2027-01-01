# Proposed Console interface

[Review](README.md) · [Delivery](delivery.md) · [Operation inventory](routes.csv)

**Proposal, version 1.** These names and JSON shapes illustrate the smallest useful public behavior. No endpoint in this document is claimed to ship today. The owning product defines the records, commands and permission rules. Reuse the same functions for the SDK, headless CLI and authorized agents. Console is a client.

## Where the interface can attach

| Source at review time | Reuse | Gap or constraint |
| --- | --- | --- |
| dotdo [main entry](https://github.com/dot-do/dotdo/blob/b13d63f8d5f7a59ed4afd71d6e83b3f304fa2c0d/api/index.ts#L586-L707) and [DOBase](https://github.com/dot-do/dotdo/blob/b13d63f8d5f7a59ed4afd71d6e83b3f304fa2c0d/objects/core/DOBase.ts#L3484-L3596) | Existing REST/JSON-LD, noun configuration, discovery, sync and MCP concepts. | [Introspected nouns and verbs](https://github.com/dot-do/dotdo/blob/b13d63f8d5f7a59ed4afd71d6e83b3f304fa2c0d/objects/core/DOBase.ts#L3925-L3940) return empty arrays. [Verification can be skipped](https://github.com/dot-do/dotdo/blob/b13d63f8d5f7a59ed4afd71d6e83b3f304fa2c0d/objects/core/DOBase.ts#L3672-L3682) without configuration. [Some failed lists look empty](https://github.com/dot-do/dotdo/blob/b13d63f8d5f7a59ed4afd71d6e83b3f304fa2c0d/objects/transport/rest-router.ts#L430-L439). Require positively verified auth and reliable error semantics before adapting. |
| [Current Worker](https://github.com/dot-do/dotdo/blob/cfc2d6760d42480049021aaaafba3257fd54b9a1/worker.ts#L138-L175) and [v4 root DO](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/do/DO.ts#L353-L384) | Intercept the mount before namespace dispatch. The DO has health, RPC, storage info and a subclass route hook. | No uniform catalog or permissioned browser. The [default storage adapter](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/do/handlers/storage.ts#L82-L89) is memory-backed. [AdminDO](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/do/admin.ts#L158-L182) is a helper, with full reads for counts. Existing [admin UI](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/app/routes/admin/%24.tsx#L55-L109) expects separate handlers. Register explicit providers per class. |
| [Private v4 runtime](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/packages/runtime/README.md#L46-L59) | The [client](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/packages/runtime/src/client.ts#L43-L68) exposes authoritative get, forward links, journal, conditional mutations, status and pinned projections. | Separate Worker and package. [Principals](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/packages/runtime/src/definition.ts#L11-L34) grant whole scopes with write and operate flags. Add user delegation and field, row and action policy. No browser access to a privileged runtime token. |
| Pinned [ai-database schema](https://github.com/dot-org-ai/primitives.org.ai/blob/bedde68571fb4aa73903ba512a3b931f74dc4b9a/packages/ai-database/src/schema.ts#L1535-L1542) and [noun and verb APIs](https://github.com/dot-org-ai/primitives.org.ai/blob/bedde68571fb4aa73903ba512a3b931f74dc4b9a/packages/ai-database/src/schema.ts#L1143-L1150) | Derive descriptors from registered definitions when available. | Return a safe subset. Never serialize definitions wholesale, sample values, seeds, private prompts or executable code. An arbitrary DO needs an explicit adapter even when a Cloudflare binding exists. |
| Main [table model](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/shared/data/table.ts#L6-L46), [Objects adapter](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/shared/data/adapters/objects.ts#L77-L141), dashboard [backend proposal](https://github.com/dot-do/console/blob/2436460ef16fc588b632fba692cd2e5586d72816/docs/developer-backend.md#L62-L116) | Column labels, form hints, evidence, links, schema validation and outcomes are valuable presentation models. | Separate data access, effect execution, agent administration and analytics. A single adapter containing all of them would require every host to implement unrelated products. |

For a host that already has authenticated data operations, implement the mapping in the entry Worker or call those operations via an internal binding. For v4, keep the adapter next to the runtime where it can authenticate the real actor. A shared service token would attribute every edit to the same operator. Until delegation is available, limit a pilot to explicitly provisioned identities.

## Target selection

A **target** is the user-facing logical instance, either a registered single object or an authorized root within a space. Bind an opaque URL-safe target ID to the trusted host, logical class or namespace, tenant, environment, branch, variant and root identity as applicable. Resolve the physical Worker deployment separately. Keep the logical ID stable across deploys and carry an exact application release when explicitly selected. The browser may select among granted targets. It cannot supply an arbitrary binding, owner, origin or storage key. Creating or enumerating infrastructure is outside discovery.

In v4, [the scope and writer](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/packages/runtime/src/definition.ts#L81-L89) resolve a record to an owner. Physical owner placement can change. If several roots share a scope, enforce membership and visibility below the target on every read, traversal and write. A scope grant alone cannot isolate those roots. The [runtime inventory](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/packages/runtime/src/registry.ts#L332-L356) describes storage owners and telemetry, so it cannot serve as a type catalog. If this cannot be enforced, do not advertise the target.

Use structured references with separate `target`, `type`, `id` and optional `revision`. Keep identifiers opaque, including punctuation, Unicode and leading zeroes. Use a URL-safe reference or encoded fields in links. Keep sensitive filters and record bodies out of URLs. Never infer Live from a suffix. A link grants no rights.

## Minimal operations

Suggested base path is `/_console/api/v1/{target}`. Reserve GET for bootstrap and use JSON POST for structured reads and commands so record IDs and predicates stay out of access-log URLs. An existing SDK or RPC client can expose identical behavior. Avoid a second set of CRUD semantics.

| Operation | Request → response | Implementation requirement |
| --- | --- | --- |
| **GET bootstrap** | Authenticated target → safe labels, actor, API version, accepted UI compatibility, grant and schema revisions, enabled capabilities, limits and expiry. | Host resolves the target and checks current grants. No cross-tenant directory. Provide a stable failure screen if no protocol overlaps. |
| **POST describe** | Optional type and catalog cursor → authorized types, fields, relations, allowed filters, orderings, display hints and declared operations. | Prefer declared definitions. Use a configured single-record viewer for opaque objects. Hide unsupported operations, including list on point-only stores. |
| **POST read** | Type, ID and a current, snapshot or exact revision selector → visible fields, record revision, source, observed time, optional snapshot and row-specific actions. | Use owner `get` for current state. For a specified snapshot, use a pinned projection point query with type and ID. An exact revision requires a matching historical version or an explicit unavailable result. Never fall back to current. |
| **POST list** | Type, selected fields, predicate, order, limit and optional cursor → rows with revisions, snapshot, next cursor, freshness and optional scoped count. | Requires an indexed, authorized page read. Avoid unrestricted predicates or implicit totals. Omit the capability until bounded. |
| **POST links** | Reference, direction, relation, consistency and cursor → authorized references and labels with the same read context. | Current outgoing links can use owner `links`. Pinned incoming or outgoing edges use the projection. Filter hidden targets, edge metadata and counts at source. |
| **POST history** | Reference and cursor → permitted revisions, actor display, change summaries and receipt references. | Owner history is a journal across records. Add a per-record index or expose a bounded owner activity view only to explicitly entitled operators. |
| **POST change** | Registered operation, record, base revision, schema revision, typed input and idempotency key → committed receipt, pending decision, validation failure or conflict. | Start with one guarded Test patch. Enforce owner policy at commit. No raw SQL, general RPC, automatic Live promotion or free-form code. |
| **POST outcome** | Prior request ID → authorized outcome or unresolved status. | Optional recovery for reloads. Use an indexed receipt lookup scoped to actor and intent, or retry the exact original command. Never expose the operator receipt feed. |

### Example of an authorized table

Illustrative values are abbreviated. The identifier `a@live` in this example belongs to Test.

```json
{
  "api": "1.0",
  "target": {"id": "t7", "label": "Support", "environment": "test", "branch": "main", "variant": "control"},
  "actor": {"id": "u3", "label": "Casey"},
  "accessRevision": "g8",
  "schemaRevision": "s4",
  "capabilities": ["describe", "read", "list", "change"],
  "limits": {"pageSize": 50, "responseBytes": 262144},
  "expiresAt": "2027-01-01T12:10:00Z"
}
```

```json
{
  "type": "Ticket",
  "schemaRevision": "s4",
  "fields": [
    {"id": "subject", "type": "string", "readOnly": true},
    {"id": "status", "type": "enum", "values": ["open", "closed"]}
  ],
  "order": ["id"],
  "filters": {"status": ["eq"]},
  "operations": [{"id": "ticket.setStatus", "input": ["status"], "requiresRevision": true}]
}
```

Use semantic types for timestamps, arbitrary-precision numbers, documents and relation targets. Provide explicit formatting units and nullability. Distinguish missing from null, zero, redacted and pending. For unknown types render safely as read-only text. Only expose fields that may be disclosed, including in JSON, search, errors, history, summaries and command suggestions. Escape untrusted values and allowlist links and presentation hints.

### Bounded browsing and freshness

```json
{
  "rows": [{"id":"a@live","revision":"rv27","values":{"subject":"Duplicate alert","status":"open"},"actions":["ticket.setStatus"]}],
  "source": "published",
  "snapshot": "p19",
  "observedAt": "2027-01-01T12:00:00Z",
  "next": "cursor2"
}
```

- Start with a per-type index ordered by stable ID at an immutable snapshot. Add indexes only for advertised filter and sort combinations. Apply authorization before returning rows, counts or facets. A cursor binds target, current access revision, schema, snapshot, normalized query and last sort tuple including the ID. Reject mismatches. Bound scanned rows, bytes, time and fan-out as well as returned rows.
- Console [requests page numbers, filters and search](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/shared/data/list.ts#L30-L48) and [requires totals](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/shared/data/table.ts#L188-L196). Replace arbitrary page jumps with Next and Back when no exact count exists. Exact totals, full text, linked sorting and grouped values are optional. A failed read must never render as zero rows.
- The [projection](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/packages/runtime/src/projection/README.md#L13-L33) supports point, scalar equality and graph selectors. Its read budgets include 32,768 rows, with no public result cursor. [The provider](https://github.com/dot-org-ai/primitives.org.ai/blob/bedde68571fb4aa73903ba512a3b931f74dc4b9a/packages/ai-database/src/durable.ts#L336-L355) filters or [slices after fetching matches](https://github.com/dot-org-ai/primitives.org.ai/blob/bedde68571fb4aa73903ba512a3b931f74dc4b9a/packages/ai-database/src/durable.ts#L134-L152). Asking for 50 rows alone does not bound the work.
- Opening a row from a published list should preserve its snapshot. Offer an explicit refresh against the owner before editing. For a combined view use the same `asOf` cut for all panels. An `atLeast` receipt is a lower bound, never an exact historical selection. Keep cross-owner positions as a vector. Avoid a fabricated global order.
- After a successful edit, show the authoritative receipt immediately. If the published view has yet to cover it, show **Committed · index updating**. Read the current owner or retry a bounded projection read with the receipt. Never submit a second write to fix a lagging read.

### A change that survives retries

```http
POST /_console/api/v1/t7/change
Content-Type: application/json
Idempotency-Key: edit_01J_example_835

{"type":"Ticket","id":"a@live","operation":"ticket.setStatus","baseRevision":"rv27","schemaRevision":"s4","input":{"status":"closed"}}
```

```json
{"state":"committed","requestId":"edit_01J_example_835","receipt":"rc81","revision":"rv28","publication":"pending"}
```

1. Resolve actor and target from the authenticated request. Recheck operation, environment, current grant, fields and schema. Treat displayed capabilities as hints. Use the same business command, validation and effects as non-UI clients. Merge authorized fields with the complete record at the owner so hidden data survives.
2. Bind the precondition to the exact target, type, ID, generation and record sequence. In v4 use [generation and expected sequence](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/packages/runtime/src/worker.ts#L189-L215), preserving UInt64 sequences as strings. Never expose or trust a physical route as authorization.
3. Persist the logical intent before dispatch when reconstruction could vary, including the exact computed command. Reuse it after a lost response. The [durable owner](https://github.com/dot-org-ai/primitives.org.ai/blob/bedde68571fb4aa73903ba512a3b931f74dc4b9a/packages/digital-objects/src/durable-worker.ts#L621-L670) deduplicates by action or key plus step and checks the command including actor. Generate unique, stable action and key identities per intent, never a constant like `edit`. A changed payload with the same key is a conflict. Enforce any wider uniqueness promise across owners in the host.
4. Record the actor, target, operation, request, old and new revisions, outcome and receipt without logging protected inputs. Recheck access before returning recovery data. An accepted proposal gets **202 pending** with its own ID. Approval rechecks the exact proposed revision and produces a separate result. Undo and restore require fresh preconditions.
5. Start with one record. [Promotion across owners](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/packages/runtime/src/branches.ts#L254-L258) can partially commit. For batches surface per-item statuses, resumable progress and conflicts. Never imply that UI rollback reverses a data change.

### Errors and optional capabilities

Translate the [runtime's coarse error responses](https://github.com/dot-do/dotdo/blob/c6e6196c5d2a369b74b5e33e763747de9b72b0b7/packages/runtime/src/worker.ts#L241-L256) into a documented envelope such as `{"code":"revision_conflict","requestId":"…","retryable":false}`. Return only permissible details. Proposed behavior follows.

| Condition | UI behavior |
| --- | --- |
| 401 expired or revoked, 403 denied, 404 absent or concealed | Clear protected data and controls. Reauthenticate or explain the denial without disclosing other resources. |
| 409 stale revision, schema, UI compatibility or changed retry input | Branch on the code. For an edit show an authorized diff, reload and require an explicit new decision. Never drop the precondition. |
| 410 expired cursor or snapshot | Keep the selected reference visible where permitted. Offer an explicit restart at a new cut. |
| 400/422 invalid request or value, 413 limit exceeded | Give field-specific guidance or request a smaller page. |
| 429 throttled, 503 unavailable or projection behind, network timeout | Bound retries with backoff. For uncertain writes recover the original outcome first. Distinguish unavailable evidence from an empty result. |

**Activity** needs identifiers joining event, delivery, run, step, attempt, effect and receipt, including deploy revision, causation and partial visibility. Start with bounded refresh. A live feed needs resumable offsets, explicit gaps, expiry and revocation. A mutation journal alone cannot establish that an email was delivered.

**Replay and actions** need an owner-declared operation with typed inputs, side-effect classification, separate grants, budget, confirmation policy and receipts. For replay, pin source event, inputs and code. Use isolated Test storage and block external effects. A real resend is a different action. A rehearsal cannot issue an independent verdict.

**Agent parity** is already testable in the design. The [nine Console MCP tools](https://github.com/dot-do/console/blob/cc19b3fa6fca86410af32f324a80010a499f0886/app/api/mcp/tools.ts#L126-L340) suggest a useful mapping. Route `list_tables` and `describe_table` through the same descriptors and `query_table` through the same list operation. An authorized empty catalog should be empty, unlike the current missing-business error. Give `summarize_column` a separate aggregation grant. Keep `run_sql` outside the universal interface. `propose_changes` and `check_proposal` need persistent decisions, while `list_tasks` and `report_task` require a real task owner. Return the same visible fields and exact deep links under equivalent human and agent grants.

**Managed extensions** should expose links or narrow adapters. Platform supplies deployments, environment selection and rollout. api.qa supplies independent observations and expiry. devs.do supplies delivery work. Operations supplies metrics and decisions. The customer portal gets accounts, keys, usage, plans, logs, webhooks and support from their respective owners. Console should not invent missing services or infer authority from a visible link.
