# Archived end-to-end encryption work

`e2ee-wip.patch` preserves the uncommitted E2EE implementation removed from the presentation build. It is based on commit `5147e2b`, the pre-E2EE media-and-calls baseline.

To restore it later, create a separate branch from that baseline and run from the repository root:

```powershell
git apply docs/archive/e2ee-wip.patch
```

This is unfinished work. It has not been security reviewed, and the patch includes notes about known limitations.
