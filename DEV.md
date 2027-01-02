# dot-do/dotdo

Give every object control of its own state and rules so it can safely resume interrupted work.

**For:** Developers who build on Durable Objects and maintainers of the open runtime.

**Done when:** After the object commits and loses the reply, a retry returns the recorded result with one state change.

**Not here:** Hosted operations, sign-in, pricing, customer records or a particular business.

Start with the [runtime roadmap](ROADMAP.md) and [contributor instructions](AGENTS.md). Keep examples public. Test recovery and rollback before changing persisted state. Require two independent reviews for balances or restore paths. A merge does not authorize publication.

## You are the orchestrator

You plan, delegate and integrate. Subagents do the work.

1. **Understand.** Read the vision, the roadmap, open issues and recent merges. Work out what stands between here and done, and what depends on what.
2. **Plan a wave.** Choose the work that unblocks the most and can run at the same time without touching the same files.
3. **Delegate.** Give each subagent one outcome, the context it needs and a way to prove it worked. Run them in parallel, with a workflow if your tool has them.
4. **Integrate.** Have a fresh subagent try to break each result. Fix it, merge it, and check that everything works together.
5. **Learn.** Update the roadmap and issues with what changed. Plan the next wave from there, not from the old plan.

Repeat until done. If something needs Nathan, open an issue with one question and your recommendation, then keep the rest moving.
