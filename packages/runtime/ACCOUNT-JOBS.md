# Job holds · draft 3

An addition to the account owner contract (`ACCOUNT.md`, PR #75) for work that takes hours or days. **Nothing here is built.** It waits for the real cases from the first startups. Without `kind`, every call works as `ACCOUNT.md` says.

## What a hold is

A hold sets aside balance the customer **already has** in this account: a prepaid purchase or included use. It is not a card authorization. It contacts no bank, and payments.do learns nothing from it. If the balance is too small, `reserve` refuses with `over_limit` and the customer buys first. Money returns to a card only through a payments.do refund.

**Uses or money.** A meter counts whole units of anything. Normally a job holds one use of an offer the customer bought. An operation has no price of its own: a 250 USD review is an offer that costs 250 USD and includes one use. If the job gives no result, the use comes back. Money paid for the offer itself returns only under the seller's refund terms, through payments.do.

**Uses beyond those included** are best counted in uses too: set the meter's limit to the included uses plus what the ceiling allows, and work out the bundles owed from `used`. A returned use then never leaves a bundle charged, and two jobs never both pay to start the same one.

## Reserve a job

`reserve({…, kind: "job", ttlMs})`. Accepted means this call returned `ok: true`.

| | Quick call (default) | Job |
|---|---|---|
| Longest hold | 1 hour | 31 days |
| Key revoked or expired while open | Hold ends, nothing charged | Hold stays, and can be charged up to the amount held |
| Cap on open holds | 1,000 per account | 100 per account, counted apart from quick calls (`too_many_open`) |
| A retry with another attempt while open | `in_progress` with `retryAfterMs` | `in_progress` with `expiresAt` |

**A revoked key stops every new call at once**, quick or job, and every `reserve` that presents it, including a retry that only asks for an earlier result. Another valid key of the same account can ask. Only jobs accepted before the revocation stay chargeable.

Use counts in the period in which the job was accepted. A meter that expires during the job can still be charged.

The engine keeps a durable record of each job: `id`, `attempt`, the definition version and its terms. It stores that record **before** it calls `reserve`, so a lost reply can be repeated. A sweep compares `read().holds`, which marks jobs with `kind`, with those records and releases any hold without a live job. The startup's code never sees `id` or `attempt`: it reports progress or a result, and the engine commits or releases.

## How a job ends

Exactly one of these happens. The first to reach the object wins, and the others are refused.

| Ending | Call | The buyer owes |
|---|---|---|
| Delivered | `commit` with the actual amounts | Those amounts, never more than held |
| Seller cannot deliver | `release` | Nothing |
| Cancelled before work starts | `release` | Nothing |
| Cancelled after work starts | `commit` for part, or `release` | At most what the terms allow. **No terms for a part charge: nothing** |
| Stopped for fraud or a frozen identity | `revokeGrant({id, grant, endJobs: true})` | Nothing. Ends every open job of that key in the same transaction |
| 31 days, or its shorter `ttlMs`, pass | None | Nothing. The hold is released and a later `commit` refuses with `hold_expired` |

- **Who can cancel:** the buyer, with any valid key of the account, and the seller. Both ask the startup's own operation, never this object.
- **Who decides the amount:** the terms, fixed when the buyer orders and kept with the job. The startup's code may propose a part charge. The engine commits at most what the terms allow, and neither the code nor the buyer can go above them. This object does not know why a job ended. It only enforces the ceiling and that the ending happens once.
- **No extension and no silent charge.** A job that needs longer is a new `reserve`, which the buyer accepts. The engine should warn the seller before `expiresAt`.
- **Longer than 31 days:** make the earlier result the thing sold, and refund later if the outcome fails. For a placement checked after 90 days, charge when the placement is made.
- **Cancel and delivery at the same moment:** one wins. If `commit` won, cancellation answers `already_committed`, and any money back is a refund.

## What the definition must say

The engine cannot guess that an operation is a job. Field names here belong to the definition format.

- **Longest time**, for example `takes: 5 days`. Having it is what makes the operation a job. It becomes `ttlMs`. The format sets no maximum. This service allows 31 days, so the engine refuses a longer one when it compiles.

Cancellation terms are not in format 1, so a buyer who cancels owes nothing. A later optional field can name the most owed once work has started.

There are no separately paid steps. Each paid step is its own operation with its own price and result. An outcome checked later, such as a placement after 90 days, is a refund promise on a job already charged when its result was delivered.

**No result, no charge:** failure, a missed deadline and a fraud stop always cost nothing. If cancellation terms are added later, the one exception is a buyer who cancels under terms they saw when ordering.

## Example

```json
{"id":"order_7","attempt":"try_a","grant":"key_1","operation":"Contract.review","kind":"job",
 "anyOf":[[{"meter":"purchase_9","amount":"1"}]],"ttlMs":604800000,"requestHash":"<sha256>"}
```

Work starts, `key_1` is revoked, and the review is delivered on day 5: `commit` spends the use. Had nothing been delivered by day 7, the use would have come back.

## Counterexamples that must fail

| Attempt | Result |
|---|---|
| Any `reserve` with the revoked `key_1`, including a repeat of `order_7` | `grant_revoked` |
| `commit` of more than was held | `over_hold` |
| `commit` after the hold expired, or after a cancellation released it | `hold_expired`, `already_released` |
| `release` after delivery was charged | `already_committed` |
| `commit` after `revokeGrant` with `endJobs` | `grant_revoked` |
| `kind: "job"` with `ttlMs` over 31 days, a quick call with `ttlMs` over 1 hour, or any other `kind` | `invalid_request` |
| The same `id` with another `kind` | `id_reused` |
