# Account owner contract · draft 2

One SQLite Durable Object holds one customer account of one tenant: its grants, its meters and every decision made on them. The object decides inside its own transaction. Copies in ClickHouse never decide a balance, a limit or whether something ran.

**May still change:** field names marked †. **Will not change:** the four outcomes, replay rules and refusal reasons.

## Address

`{tenant, env, ns, account}` names an account. Callers reach it through the `Accounts` entrypoint on a private service binding. The binding's `props` are `{env, caller, role, tenants?}`. They fix `env`, the caller's name and what it may do, and can restrict tenants. Missing or malformed props refuse every call. Never bind another Worker to the Durable Object itself: its methods trust their caller. A caller cannot widen them in a request. Tenant, namespace and account come from a verified key, never from the customer's request.

| Role | Calls |
|---|---|
| `use` | `reserve` `commit` `release` `read` |
| `manage` | `use`, and `putGrant` `revokeGrant` `setMeter` `credit` `history` `copied` |
| `operate` | `manage`, and `export` `import` `move` `discard` `check` |

## Meters

A meter counts whole units as decimal strings of up to 38 digits: calls, or millionths of a currency unit. It has a `limit` and tracks `held` and `used` per period. A reservation is only taken when `used + held` stays within `limit`. Use one meter for included calls and another for the spending ceiling.

- **`period`** is `hour`, `day` or `month` on the UTC calendar, or `none`.
- **`from`** (optional, `month` only, epoch milliseconds) counts months from that moment. Every start is computed from the original anchor and clamped to the month's last day: bought January 31, the next starts are February 28 (29 in a leap year), then March 31. Time before `from` belongs to the first period.
- **`expiresAt`** (optional, epoch milliseconds) stops new holds from that moment. A hold taken before it can still commit.
- **A hold counts in the period it was taken in**, even if it commits in the next one. The next period starts empty.

## Calls

| Call | Does | Refuses with |
|---|---|---|
| `putGrant({id, grant, operations, expiresAt})` | Creates or replaces a customer key's permission. `expiresAt` is epoch milliseconds or `null` | `grant_revoked` (a revoked grant stays revoked) |
| `revokeGrant({id, grant})` | Takes effect for every later decision and ends the grant's open holds. An unknown grant is recorded as revoked | |
| `setMeter({id, meter, period, limit, from?, expiresAt?})` | Sets a limit, replacing earlier credits. Lowering it below use blocks new holds and keeps history | `period_fixed` (`period` and `from` cannot change: use a new meter) |
| `credit({id, meter, amount})` | Raises a `none` meter's limit once per payment event | `no_meter`, also when the meter has expired. A limit past 38 digits is `invalid_request` |
| `reserve({id, attempt, grant, operation, anyOf, ttlMs, requestHash})` | Holds the first alternative that fits, before the work starts | `no_grant` `grant_revoked` `grant_expired` `not_allowed` `no_meter` `over_limit` `too_many_open` `in_progress`, or the way this attempt ended |
| `commit({id, attempt, lines, resultHash, result?})` | Turns the hold into use and keeps the result | `no_reservation` `hold_expired` `already_released` `wrong_meters` `over_hold` `grant_revoked` `grant_expired` |
| `release({id, attempt, reason})` | Ends the hold and charges nothing | `no_reservation` `already_committed` |
| `read()` | Meters, grants and open holds now (the first 1,000, with the full count in `openHolds`), the object's `storedBytes`, and how many journal entries of this epoch no copy has confirmed (`pending`) | |
| `history({after, limit})` | The hash-chained journal, for copies. Returns `{rows, next, head}`. It has all there is when `next` equals `head` | |
| `copied({through, digest})` | Records how far a copy has got. `pending` never blocks a customer | |

Every change returns `{ok: true, replayed, state†, receipt}` or `{ok: false, reason}`. A refusal changes nothing and is not journaled. Any call can also refuse with `invalid_request`, `forbidden`, `id_reused`, `moving` (a restore is finishing, usually well under a second: try again) or `unsupported_schema` (this build is too old for the stored data).

Anything else, a thrown error or HTTP 5xx, means **unknown**. The change may have happened. Repeat the identical call.

## Reserve

**Alternatives.** `anyOf` lists 1 to 8 alternatives, each 1 to 4 lines of `{meter, amount}`. The object holds the first alternative that fits completely, all its lines or none. An alternative naming an unknown or expired meter cannot be used. If that rules out every one, the reason is `no_meter`. Otherwise, when none fits, it is `over_limit`. The same meter twice in one alternative is `invalid_request`.

**What identifies an action.** `id` is chosen by the caller and names one action for the life of the account. A repeated `reserve` compares only `operation` and `requestHash`. A mismatch is `id_reused`. The grant, alternatives, `ttlMs` and attempt may differ.

**Authorised every time.** Every `reserve`, replay included, first checks the grant it presents, as of now. A revoked key cannot fetch an earlier result. A second valid key can retry.

**Open holds.** An account holds at most 1,000 reservations at once. The next is `too_many_open`. Expired holds do not count. The cap is shared by all grants of the account, so one key can fill it for up to an hour. Revoking that grant ends its holds and frees them.

**Attempts.** `attempt` is a random id the caller makes for one try.

| The action is | Same attempt | Another attempt |
|---|---|---|
| held | Original receipt, `replayed: true` | `in_progress` with `retryAfterMs` |
| committed | Original receipts, `state: "committed"`, the chosen lines and the stored result | The same |
| released, expired or ended by a revoke | `already_released`, `hold_expired` or `grant_revoked` | A new hold, with its own lines |

When the grant behind an open hold has expired, nobody can commit it. Another attempt with a valid grant then takes over at once, and the old attempt ends as `grant_expired`.

An attempt that ended stays ended. Its `commit` refuses, even when a later attempt has committed.

`reserve` returns `{ok, replayed, state, receipt, lines, expiresAt}`. Once committed it adds `commit` (the commit receipt) and `result`.

## Commit and release

`lines` must name exactly the chosen meters (`wrong_meters`), each at or below its hold (`over_hold`). `"0"` is allowed.

`result` is an optional string of at most 64 KiB of UTF-8 whose SHA-256 is `resultHash`. It is stored in the same transaction, outside the journal, which holds only `resultHash`. It is kept for at least 48 hours and then pruned in bounded steps. A later replay still says committed, with `result: null`. The object does not count or limit how often a caller then redoes the work, so the caller must. A `commit` that left the result out can be repeated with it during those 48 hours, and it is then kept. Results never appear in `history`.

`commit` and `release` carry no grant. An exact replay returns the original receipt, even after the grant is revoked. A different body under the same `id` and `attempt` is `id_reused`. Repeating a `commit` without `result`, or with it, is the same body.

All other changes (`putGrant`, `revokeGrant`, `setMeter`, `credit`) compare the whole body, and share the one space of ids.

## Read

Times are epoch milliseconds. Amounts are decimal strings. What is left is `limit - used - held`, and can be below zero after a limit is lowered.

```json
{"ok":true,"at":1798822956870,"epoch":1,"head":{"seq":"4","digest":"<sha256>"},"pending":4,"storedBytes":102400,
 "meters":[
   {"meter":"free-calls","period":"day","limit":"100","expiresAt":null,"start":1798761600000,"used":"0","held":"1"},
   {"meter":"purchase_9","period":"month","from":1798822955361,"limit":"5000","expiresAt":1830358956361,"start":1798822955361,"used":"0","held":"0"}],
 "grants":[{"grant":"key_1","operations":["JobListing.search"],"expiresAt":null,"revoked":false}],
 "holds":[{"id":"req_1","attempt":"try_a","grant":"key_1","operation":"JobListing.search","expiresAt":1798822986625,
           "lines":[{"meter":"free-calls","amount":"1"}]}],
 "openHolds":1}
```

`start` is when the meter's current period began, `null` for a `none` meter. `used` and `held` count that period only. `from` appears only when it was set. Expired meters and revoked grants stay listed.

## Receipts

`{tenant, env, ns, account, epoch, seq, digest, call, id, inputHash}`, the same bytes on every replay. `digest` is the journal entry's hash and `inputHash` the SHA-256 of the canonical body without `result`. A commit receipt also has `{operation, grant, lines, resultHash, at}`: the grant used, the chosen meters with the amounts charged, and the commit time.

## Order of work

`reserve` → do the work → `commit` with the result → send the reply. Send nothing if `commit` refuses.

- **Killed before commit:** the hold expires after `ttlMs` (at most one hour) and charges nothing. Retry with the same `id` and a new `attempt`.
- **Killed after commit, before the reply:** `reserve` again with the same `id`. It answers `state: "committed"` with the result. Send it; nothing is charged again. If the result has been pruned, redo the read.
- **Grant expired in flight:** `commit` refuses with `grant_expired`, and the hold keeps its balance until the caller releases it, its `ttlMs` ends or a new attempt with a valid grant takes over. The caller should `release`.
- **Revoked in flight:** `commit` refuses and the hold has ended. This suits reads, where nothing has left yet. An external effect such as a payment needs the effect runner in `digital-objects`, not this contract.

## Restore

An account lives in one object per **epoch**, starting at 1. A restore copies it into the next epoch.

| Call (`operate`) | Does |
|---|---|
| `export({epoch, after, limit})` | `history` of one named epoch, with the unpruned results. Works after the epoch has moved |
| `import({epoch, rows, results})` | Verifies each page's chain and adds it to an epoch that has not served yet. Repeating a page is harmless |
| `move({epoch, expect?})` | Copies the last entries, then switches the account to `epoch + 1`. `expect: {epoch, seq, digest}` names the entry it must start from |
| `discard({epoch})` | Empties an epoch that has never served, so another copy can be imported. Otherwise `already_active` |
| `check({epoch})` | Replays the whole journal, verifies its chain and compares every balance with the live tables |

**When `move` switches.** An epoch starts at one exact entry. That is the last entry of `epoch`, or the one named in `expect`. It is checked in the same transaction that starts the new epoch. Until the old epoch is sealed it keeps serving, whatever `move` answers. If new entries keep arriving, `move` holds changes off (`moving`) for at most 3 seconds at a time, and each pause ends by itself. Far behind, it answers `import_incomplete`: import more and repeat. After the switch the old object keeps its journal, refuses every change and points to the new epoch. The entrypoint follows that pointer, so callers keep the same address. Earlier receipts, holds, grants, meters and results carry over unchanged.

**When `move` refuses.** It reports `head`, the original's last entry, and `copy`, the last entry in `epoch + 1`. `lost: {count, from, through}` are the entries a switch would leave out. When the storage that held them is gone, `count` and `through` are `null`.

| Answer | It means | Do |
|---|---|---|
| `diverged`, and `head` has entries | The copy is not from this journal, or the original lost entries and then accepted others | `discard` the copy and restore again. Only if the copy is the better one, repeat `move` with `expect` set to `copy` |
| `diverged`, and `head.seq` is `0` or below `copy.seq` | The original lost its storage or its last entries | If you trust the copy, repeat with `expect` set to `copy`. Otherwise `discard` it and restore from a copy elsewhere |
| `diverged`, and `lost.from` is in `epoch + 1` | The new epoch may have served, and its storage is gone or another copy is in its place | Repeat with `expect` set to `head` |
| `already_active` | The new epoch started, and lacks `lost` or started somewhere other than `expect` | Nothing can be switched. Recover the entries in `lost` by hand from `export` of `epoch` |

A switch that leaves entries out needs `expect`. Its answer carries `lost`, and so does the first entry of the new epoch. `restore()` in [restore.ts](src/account/restore.ts) stops at the first refused page. Given a copy elsewhere, it passes that copy's last entry as `expect`, so entries that only the original has are left out and reported in `lost`.

- If the account stays `moving`, or anything interrupted a restore, repeat `move`. If the copy was discarded meanwhile, repeat the restore: the sealed original can still be exported.
- `head_moved` is internal to a move: the original accepted another entry after the proof. `move` then looks again.
- An epoch without entries asks the next one before it serves, so each new account also creates one empty object.

**`check`** works in short steps beside live calls, in tables of its own that took about 15% more space in a local test, until it ends. One call may answer `done: false`: repeat it. The last answer is `{done: true, equal, problem?}`, where `problem` is `journal`, `held` or the table that differs. It changes no balance. A balance altered after its page was compared is found by the next run.

An altered page, or one from another account, is `invalid_export`. New entries for an epoch that already serves are `already_active`.

Cursors are `"<epoch>:<seq>"`, and `"0:0"` is the start, so a copy continues correctly across a restore. A cursor ahead of the journal is `invalid_request`, never an empty page.

## Limits

- **Lifetime.** Each charge stores about 11.7 KB (measured locally, 2,000 charges, without results) and nothing but results is ever removed. One object holds 10 GB, so an account ends after about 860,000 charges. Watch `storedBytes`. `check` needs free space too.
- **Clock.** Time never runs backwards in an account. If the host's clock jumps forward and an entry is journaled, the account stays at that time until the real clock catches up: periods do not roll over and holds do not expire meanwhile. A refusal writes nothing, so the time it was decided at is remembered only while the object stays in memory. After a restart, time resumes from the last stored entry or the host's clock, whichever is later.
- **Pointer.** The pointer to the new epoch lives in the old object. If that object loses all its storage, it finds the next epoch again. If it is put back to a point before the switch, it serves its old entries until `move` is repeated. If nothing but its storage held an entry, that entry is gone.
- **Late results.** A result added to an earlier commit while a restore is copying may not carry over.
- **Signatures.** Journals are hashed, not signed. The `operate` role is trusted.

## Example

```json
{"call":"reserve","at":{"tenant":"studio","env":"test","ns":"careers.example","account":"acct_1"},
 "body":{"id":"req_1","attempt":"try_a","grant":"key_1","operation":"JobListing.search",
         "anyOf":[[{"meter":"free-calls","amount":"1"}],[{"meter":"spend-usd","amount":"2000"}]],
         "ttlMs":30000,"requestHash":"<sha256>"}}
```

With the free calls used up and `limit: "2000"` on `spend-usd`, `req_1` holds the spend. Two requests racing for that last amount give one hold and one `over_limit`.

On a service binding this is `env.ACCOUNTS.reserve(at, body)`. The Test address takes `POST /v1/reserve` with `{at, body}` and a bearer key. A decision, including a refusal, is HTTP 200. `invalid_request` is 400, a missing or unknown key 401, `forbidden` 403 and an oversized body 413.

## Counterexamples that must fail

| Attempt | Result |
|---|---|
| `req_1` again with another `requestHash` or `operation` | `id_reused` |
| `req_1` again with another `attempt` while held | `in_progress` |
| `req_1` again with a revoked key, after it committed | `grant_revoked` |
| `commit` of `req_1` with `amount: "2001"` | `over_hold` |
| `commit` of `req_1` naming `free-calls`, or no meter | `wrong_meters` |
| `commit` after `release`, or after the hold expired | `already_released`, `hold_expired` |
| `commit` by `try_a` after `try_b` took over | `hold_expired`, `already_released`, `grant_revoked` or `grant_expired`: how `try_a` ended |
| tenant A's grant id sent to tenant B's account | `no_grant` |
| `amount` of `"-1"`, `"1.5"`, `"01"`, `1` or `""`, or a field this page does not name | `invalid_request` |
