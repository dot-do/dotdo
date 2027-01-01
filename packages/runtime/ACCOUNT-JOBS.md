# Job holds · draft 1

An addition to the account owner contract (`ACCOUNT.md`, PR #75) for work that takes hours or days. **Nothing here is built.** Without `kind`, every call works as `ACCOUNT.md` says.

## What a hold is

A hold sets aside balance the customer **already has** in this account: a prepaid purchase or included use. It is not a card authorization. It contacts no bank, and payments.do learns nothing from it. If the balance is too small, `reserve` refuses with `over_limit` and the customer buys first. Money returns to a card only through a payments.do refund.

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

The caller stores `id` and `attempt` durably before it starts work, so a restarted worker can finish and commit.

## How a job ends

Exactly one of these happens. The first to reach the object wins, and the others are refused.

| Ending | Call | The buyer owes |
|---|---|---|
| Delivered | `commit` with the actual amounts | Those amounts, never more than held |
| Seller cannot deliver | `release` | Nothing |
| Cancelled | `release`, or `commit` for work already done | What the definition's cancellation terms say. **No terms: nothing** |
| 31 days, or its shorter `ttlMs`, pass | None | Nothing. The hold is released and a later `commit` refuses with `hold_expired` |

- **Who can cancel:** the buyer, with any valid key of the account, and the seller. Both ask the startup's own operation, never this object.
- **Who decides the amount:** the engine, from the terms of the definition version the job was accepted under. This object does not know why a job ended. It only enforces the ceiling and that the ending happens once.
- **No extension and no silent charge.** A job that needs longer is a new `reserve`, which the buyer accepts. The engine should warn the seller before `expiresAt`.
- **Cancel and delivery at the same moment:** one wins. If `commit` won, cancellation answers `already_committed`, and any money back is a refund.

## What the definition must say

The engine cannot guess that an operation is a job, so the definition marks it:

1. that the operation is a job;
2. its longest duration, at most 31 days, which becomes `ttlMs`;
3. its cancellation terms: what is owed once work has started, as an amount or a share of the price, or nothing.

## Example

```json
{"id":"order_7","attempt":"try_a","grant":"key_1","operation":"Contract.review","kind":"job",
 "anyOf":[[{"meter":"purchase_9","amount":"250000000"}]],"ttlMs":604800000,"requestHash":"<sha256>"}
```

Work starts, `key_1` is revoked, and the review is delivered on day 5: `commit` charges up to `250000000`. Had nothing been delivered by day 7, nothing would be owed.

## Counterexamples that must fail

| Attempt | Result |
|---|---|
| Any `reserve` with the revoked `key_1`, including a repeat of `order_7` | `grant_revoked` |
| `commit` of more than was held | `over_hold` |
| `commit` after the hold expired, or after a cancellation released it | `hold_expired`, `already_released` |
| `release` after delivery was charged | `already_committed` |
| `kind: "job"` with `ttlMs` over 31 days, a quick call with `ttlMs` over 1 hour, or any other `kind` | `invalid_request` |
| The same `id` with another `kind` | `id_reused` |
