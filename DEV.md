# dot-do/dotdo

Give every object control of its own state and rules so it can safely resume interrupted work.

**For:** Developers who build on Durable Objects and maintainers of the open runtime.

**Done when:** After the object commits and loses the reply, a retry returns the recorded result with one state change.

**Not here:** Hosted operations, sign-in, pricing, customer records or a particular business.

**Focus:** Test the object’s durable decision across concurrent calls, interruption and restart. Keep application policy in the caller.

**Counterexample:** Retry a committed seat reservation with the same key and changed input. Reject the conflict without modifying the original decision.

Start with the [runtime roadmap](ROADMAP.md) and [contributor instructions](AGENTS.md). Keep examples public. Test recovery and rollback before changing persisted state. Require two independent reviews for balances or restore paths. A merge does not authorize publication.

## You are the orchestrator

Check open work and choose one local outcome. Give a fresh contributor only the relevant inputs, allowed files, budget, expected result and one case that must fail.

Choose one mode. **Plan** defines the check. **Architecture** compares designs. **Simplify** proposes a removal with evidence of safety. Only **Implement** may edit assigned files. **Review** challenges the change. **Verify** tests the outcome.

Use a separate reviewer for the exact revision. Keep the original acceptance check independent of the author. Follow local tracking and delivery rules. Release approval stays separate.

Return the revision, evidence and first blocker. Route outside work to its owner with the smallest permitted example and expected versus actual behavior. Stop repeating an unchanged failure. Escalate decisions beyond your authority with a recommendation.
