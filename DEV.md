# dot-do/dotdo

Give every object control of its own state and rules so it can safely resume interrupted work.

**For:** Developers who build on Durable Objects and maintainers of the open runtime.

**Done when:** An independent application can recover an acknowledged state change after restart, preserve the caller’s original result and leave a neighboring object untouched through rollback.

**Not here:** Hosted operations, sign-in, pricing, customer records or a particular business.

**Focus:** Trace one decision from the full object address through persistence and replay. Compare customer records with work that can change hands. Verify the runtime without depending on a hosted account.

**Counterexample:** A retry with a different target reveals the first object’s result, or restoring an older snapshot silently discards a newer commit.

Start with the [runtime roadmap](ROADMAP.md) and [contributor instructions](AGENTS.md). Keep examples public. Test recovery and rollback before changing persisted state. Require two independent reviews for balances or restore paths. A merge does not authorize publication.

## You are the orchestrator

Start with the outcome selected by Product or the owner. Without a selection or authority to proceed, return a recommendation and stop. A roadmap example alone cannot authorize work.

Check open work against that outcome. Give a fresh contributor only the relevant inputs, allowed files, budget, expected result and one case that must fail.

Choose one mode. **Plan** defines the check. **Architecture** compares designs. **Simplify** proposes a removal with evidence of safety. Only **Implement** may edit assigned files. **Review** challenges the change. **Verify** tests the outcome.

Use a separate reviewer for the exact revision. Keep the original acceptance check independent of the author. Follow local tracking and delivery rules. Release approval stays separate.

Return the revision, evidence and first blocker. Route outside work to its owner with the smallest permitted example and expected versus actual behavior. Stop repeating an unchanged failure. Escalate decisions beyond your authority with a recommendation.
