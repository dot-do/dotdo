# ADR-008: The `ResolveManifest` shape is canonical in org.ai (pointer)

## Status

Proposed — **pointer to a LIVING CANDIDATE.** The canonical decision is **org.ai ADR 0019**, which is itself *not ratified* (round-3 pending). This local ADR carries no model content of its own; it exists so an agent standing in dotdo discovers the canon.

## Date

2026-08-22

## Context

`resolve(identifier) → ResolveManifest` — the single public verb whose value is the ~9-category upper-ontology of any identified thing (VIN, party, place, agent, document) — is a **cross-repo constitutional shape**, not a dotdo-local decision. dotdo is the runtime/framework layer (Node.js-analog); when it *computes* a manifest (the projector, the registry join, the event substrate fold), it consumes a shape that is owned upstream. Per org.ai ADR 0000, cross-repo shapes live in the standards body (org.ai), and every governed repo carries a thin pointer so the canon is discoverable from anywhere.

## Decision

**The canonical home of the `ResolveManifest` shape is [org.ai ADR 0019](https://org.ai) — `docs/adr/0019-resolve-manifest-nine-category-superset.md`.** Its ADRs supersede any conflicting local document.

- dotdo does **not** define, fork, or duplicate the nine-category model, the verb lattice (`resolve = identify · [bind] · [enrich]`), or the project-down-or-declare-no-home invariant. It implements against them.
- **This is a living candidate, not ratified.** ADR 0019 is round-3 pending on the `Representation` home the party subdomain demanded (open O1) and the recurrence-rule substrate home (open O2). Do not treat the shape as frozen; track ADR 0019 for the ratified version.
- A one-line pointer is added to dotdo's `CLAUDE.md` per org.ai ADR 0000 §3.

## Consequences

### Positive

- An agent in dotdo discovers the canonical resolver shape and does not re-derive or fork it.
- When ADR 0019 ratifies (founder owner-merge) and moves, dotdo tracks one upstream document rather than reconciling a local copy.

### Negative

- The shape is provisional; dotdo implementations against it may need revision when O1/O2 close in round-3.

### Neutral

- No model content lives here by design; this ADR is a signpost.

## Alternatives Considered

- **Duplicate the nine-category model here.** Rejected — recreates the stale-local-doc failure ADR 0000 forbids; the shape is constitutional and binds every layer.
- **No pointer (rely on the runtime code).** Rejected — an agent reading only dotdo would not discover the canon; ADR 0000 §3 requires the pointer.

## References

- **org.ai ADR 0019** — `docs/adr/0019-resolve-manifest-nine-category-superset.md` (the canonical `ResolveManifest`; living candidate)
- org.ai ADR 0013 (the identity-complete resolver ADR 0019 extends), ADR 0011 (superset mandate), ADR 0012 (Representation / Mandate), ADR 0000 (two-tier ADR charter + pointer convention)
- stack ADR 0010 (the cross-layer doctrine — how the resolver bet threads org.ai / .do / .studio / vin / vis)
- Incubation provenance: `vin/docs/brainstorms/2026-08-21-superset-identity-resolver/`
