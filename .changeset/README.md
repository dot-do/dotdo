# Changesets

The v4 workspace includes the packages in `packages/*`. Run `pnpm -r list --depth -1` to check the inventory. The legacy directories at the repository root contain some of the same package names.

Use the [Changesets CLI](https://github.com/changesets/changesets) to record a change with `pnpm dlx @changesets/cli` or inspect pending changes with `pnpm dlx @changesets/cli status`. The release workflow runs on `main`. Pushing to `v4` runs workspace checks without publishing packages.
