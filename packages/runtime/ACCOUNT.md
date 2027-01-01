# Account owner contract · draft 1

One SQLite Durable Object holds one customer account of one tenant: its grants, its meters and every decision made on them. The object decides inside its own transaction. Copies in ClickHouse never decide a balance, a limit or whether something ran.

**May still change:** field names marked †. **Will not change:** the four outcomes, replay rules and refusal reasons.

## Address

`{tenant, env, ns, account}` names an account. Callers reach it through the `Accounts` entrypoint on a private service binding. The binding's `props` fix `env` and the caller's name, and can restrict tenants. A caller cannot widen them in a request. Tenant, namespace and account come from a verified key, never from the customer's request.

## Meters

A meter counts whole units as decimal strings: calls, or millionths of a currency unit. It has a `limit`, a `period` (`day`, `month` or `none`, in UTC), and tracks `held` and `used`. `used + held` can never exceed `limit`. Use one meter for included calls and another for the spending ceiling. One reservation can hold several meters, and holds all of them or none.

## Calls

| Call | Does | Refuses with |
|---|---|---|
| `putGrant({id, grant, operations, expiresAt})` | Creates or replaces a customer key's permission | `grant_revoked` (a revoked grant stays revoked) |
| `revokeGrant({id, grant})` | Takes effect for every later decision, including the commit of work in flight | |
| `setMeter({id, meter, period, limit})` | Sets a limit. Lowering it below use blocks new holds and keeps history | |
| `credit({id, meter, amount})` | Raises a `none` meter's limit once per payment event | `no_meter` |
| `reserve({id, grant, operation, lines, ttlMs, requestHash})` | Holds `lines: [{meter, amount}]` before the work starts | `no_grant` `grant_revoked` `grant_expired` `not_allowed` `no_meter` `over_limit` |
| `commit({id, lines, resultHash})` | Turns the hold into use. Actual amounts cannot exceed the hold | `no_reservation` `hold_expired` `already_released` `over_hold` `grant_revoked` `grant_expired` |
| `release({id, reason})` | Ends the hold and charges nothing | `no_reservation` `already_committed` |
| `read()` | Meters, grants and open holds now | |
| `history({after, limit})` | The hash-chained journal, for copies and export | |

Every change returns `{ok: true, replayed, state†, receipt}` or `{ok: false, reason}`. The receipt is the same bytes on every replay: account route, sequence, digest, call, id and input hash. A refusal changes nothing and is not journaled.

`id` is chosen by the caller and identifies the action. Repeating a call with the same `id` and body returns the original receipt. The same `id` with a different body fails with `id_reused`. `reserve`, `commit` and `release` of one action share one `id`.

## Order of work

`reserve` → do the work → `commit` → send the reply. Send nothing if `commit` refuses.

- **Killed before commit:** the hold expires after `ttlMs` and charges nothing.
- **Killed after commit, before the reply:** repeat with the same `id`. `reserve` answers `replayed: true, state: "committed"`. Redo the read and send it; do not charge again.
- **Revoked in flight:** `commit` refuses and the hold ends. This suits reads, where nothing has left yet. An external effect such as a payment needs the effect runner in `digital-objects`, not this contract.

## Example

```json
{"call":"reserve","at":{"tenant":"studio","env":"test","ns":"lei.example","account":"acct_1"},
 "body":{"id":"req_1","grant":"key_1","operation":"LegalEntity.lookup","lines":[{"meter":"spend-usd","amount":"2000"}],"ttlMs":30000,"requestHash":"<sha256>"}}
```

With `limit: "2000"`, `req_1` is held. Two requests racing for that last unit give one hold and one `over_limit`.

## Counterexamples that must fail

| Attempt | Result |
|---|---|
| `req_1` again with `amount: "1"` | `id_reused` |
| `commit` of `req_1` with `amount: "2001"` | `over_hold` |
| `commit` after `release`, or after the hold expired | `already_released`, `hold_expired` |
| tenant A's grant id sent to tenant B's account | `no_grant` |
| `amount` of `"-1"`, `"1.5"`, `"01"`, `1` or `""` | `invalid_request` |
