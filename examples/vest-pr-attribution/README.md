# VEST worked example: when PR cost ends

**By Vimox Shah · TokenFlow**

An agent keeps working on the same checkout after PR #27 merges. Some of its usage belongs to the PR, some belongs to later work, and some lacks enough evidence to assign. The release can reference the PR without recording the same usage a second time.

This is a realistic workflow populated with **six entirely synthetic events**. Dollar amounts are illustrative estimates, not invoices, verified savings, or Genea data. The PR and release labels are fixture identifiers; the example does not assert that a real deployment occurred.

## Reproduce

From the root of this archive or a TokenFlow checkout containing this directory, with Node.js 22.5+:

```sh
node examples/vest-pr-attribution/run.mjs
node --test examples/vest-pr-attribution/run.test.mjs
```

No package install, network, credentials, or production logs are needed. The CLI output should match [expected.json](./expected.json).

## What the fixture proves

| Event | What we know | Attribution | Estimated cost |
| --- | --- | --- | ---: |
| explicit-pr | Proposed OTel span attribute names the PR task; time alone cannot tell | PR task | $12.00 |
| before-merge | Same checkout, within task, before every possible merge time | PR task | $4.00 |
| same-reported-second | No explicit ID; event may precede the real merge or equal it | UNLINKED | $2.50 |
| next-task | Same checkout after merge, with a new explicit task ID | Follow-up task, without a shipped outcome | $24.00 |
| after-merge-no-id | Proven post-merge, but no next-task evidence | UNLINKED | $5.50 |
| release-work | Release task with the merged PR as its upstream outcome | Release task | $3.00 |

Ledger total: **$51.00 = $16.00 PR + $24.00 follow-up + $8.00 unlinked + $3.00 release work**. The release view shows **$19.00** ($16.00 upstream PR + $3.00 direct release work). It is a view over original usage IDs, **not** another $19.00 charge. Duplicate usage IDs fail validation instead of being counted twice.

The fixture models a merge source that truncates to whole seconds, so the true merge can be at any integer millisecond from 0 through 999. A timestamp stamped 0 can therefore equal or precede the actual merge. A proven exact equality is outside a known half-open task interval; the test suite checks this separately. A provider that rounds instead of truncating needs different bounds. An explicit known task ID resolves ambiguity, but a stale PR ID that contradicts proven post-merge timing does not silently override that evidence.

## Scope and references

- The [VEST v0.3 schema](https://www.tokeneconomics.com/projects/vest/schema/) defines the exclusive task end, the reserved UNLINKED ID and the upstream-outcome link. The handling of timestamp ambiguity is an illustrated policy, not a VEST conformance claim.
- The [proposed OTel convention](https://www.tokeneconomics.com/projects/vest/focus-otel-semconv/) supplies the span attribute `focus.task.id`. This fixture uses a simplified span input and does not exercise ingestion, billing joins, or the full VEST schema.
- This example is separate from the [released TokenFlow v1.4.2 PR receipt example](https://github.com/vimoxshah/tokenflow/tree/v1.4.2/examples/pr-attribution), which models a through-merge inclusive cutoff. No CLI, receipt, adapter, or production logic changes are needed.
