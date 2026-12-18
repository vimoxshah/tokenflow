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

The fixture models a merge source that truncates to whole seconds, so the true merge can be at any integer millisecond from 0 through 999. A timestamp stamped 0 can therefore equal or precede the actual merge. A proven exact equality is outside a known half-open task interval; the test suite checks this separately. A provider that rounds instead of truncating needs different bounds.

## Keep the recorded ID separate from the accounting link

The harness configuration supplies `focus.workload.id` when the event does not already carry it. The example resolves task IDs within that workload, rather than treating the task ID as globally unique. Every event is counted in its workload total, including unlinked usage. In the six-row fixture, `tokenflow-demo` accounts for all **$51.00: $43.00 linked and $8.00 unlinked**.

| If the event says… | What the example records |
| --- | --- |
| “Charge the PR,” but we know the event was after merge | Keep the recorded ID, count it on the PR, and set `reviewRequired`. Injecting that stamp into the $5.50 post-merge row moves $5.50 from unlinked to PR work without changing the $51 ledger. |
| “Charge this task,” but the workload's task catalog has no match | Keep the original value in `recordedTaskId`, report the resolved `taskId` as `UNLINKED`, and count the event in that workload. Re-evaluating with the matching task present resolves the link without changing the recorded ID. |
| No stamp and we can't tell whether it happened before merge | Leave it unlinked. The workload total still includes it. |

The test suite exercises both stamped-ID cases and checks that a matching task ID in another workload cannot claim the usage. The fixture models one task catalog, not a production ingestion or reconciliation service.

## Scope and references

- The [VEST v0.3 schema](https://www.tokeneconomics.com/projects/vest/schema/) defines the exclusive task end, the reserved UNLINKED ID and the upstream-outcome link. The handling of timestamp ambiguity is an illustrated policy, not a VEST conformance claim.
- The [proposed OTel convention](https://www.tokeneconomics.com/projects/vest/focus-otel-semconv/) supplies the span attribute `focus.task.id`. This fixture uses a simplified span input and does not exercise ingestion, billing joins, or the full VEST schema.
- This example is separate from the [released TokenFlow v1.4.2 PR receipt example](https://github.com/vimoxshah/tokenflow/tree/v1.4.2/examples/pr-attribution), which models a through-merge inclusive cutoff. No CLI, receipt, adapter, or production logic changes are needed.
