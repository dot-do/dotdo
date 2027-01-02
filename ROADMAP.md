# Runtime roadmap

[Vision](README.md) · [Orchestrator brief](DEV.md) · [Contributor instructions](AGENTS.md)

## Recover isolated application state

- [ ] Start a clean consumer with the chosen open runtime and no managed billing dependency. Record its revision, storage mode and recovery procedure.
- [ ] Have two independent namespaces use the same record ID at different nested addresses. Reopen each after a restart. Update and delete one without changing the other.
- [ ] Interrupt a committed update. Recover the same decision for an authorized retry. Refuse conflicting intent and prevent cross-object replay. Keep the last good state if recovery fails.
- [ ] Repeat with a job that changes hands. A replacement acts under its own authority on the same job. Preserve the original actor on retries and let the owning service recheck access before releasing a receipt.

Use the reservation below to expose contention. A passing example alone leaves independent adoption and recovery across upgrades open. Keep external settlement and business permissions with their respective owners.

## Recover one decision

Use a reservation for a single seat. The object owns the decision. A caller can lose a reply even after the write commits.

- [ ] Race two requests for the same seat. Record one successful reservation and a refusal for the other caller.
- [ ] Interrupt the successful call after commit and before reply. Restart the object, retry with the same key and input, and recover the original result with one state change.
- [ ] Reuse the key with changed input. Reject the conflict and confirm the original reservation is intact.

Start with [recovery tests](tests/unified-storage/chaos/idempotency-recovery.test.ts) and [cold starts](tests/unified-storage/cold-start-recovery.test.ts). Test the object in the Workers runtime and inspect the stored decision as well as both responses.

## Protect existing users during an upgrade

- [ ] Restore an older copy against a healthy object. Verify that a newer committed decision cannot disappear.
- [ ] Repeat the reservation across an upgrade and rollback. Document any incompatible state or interface and test the recovery path.
- [ ] Compare the candidate runtime with the current default branch. Identify affected consumers and verify one clean consumer against the pinned candidate before promotion.

Keep version promotion and publication separate from this checklist. Record the tested revision, runtime and recovery evidence in the change that supplies them.
