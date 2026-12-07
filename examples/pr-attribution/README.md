# Where PR cost ends

A checkout name is not a PR's lifecycle. If an agent keeps running on the same checkout after a pull request merges, attributing by checkout alone can overstate that PR's cost.

## Reproduce with TokenFlow

From a TokenFlow checkout or unpacked npm package, run:

```sh
node examples/pr-attribution/run.js
```

The example invokes the packaged `tokenflow receipt` CLI twice: a single-PR JSON receipt for the through-merge cost, and repository-level receipt JSON for the same-checkout post-merge and unattributed buckets. It uses an isolated temporary store, six synthetic usage rows with predetermined estimated costs, and a local GitHub-style PR metadata file. It requires no network, credentials, or user logs, and deletes the temporary store when it exits. Its successful stdout is an allowlist of aggregates, not the raw CLI output.

| Bucket | Synthetic estimated cost |
| --- | ---: |
| PR: work through the merge instant, inclusive | $16.00 |
| Same checkout after merge, outside this PR | $2,483.00 |
| Missing branch context, not assigned to any PR | $2.50 |
| Branch-only tally that would misprice this PR | $2,499.00 |
| All usage, reconciled | $2,501.50 |

The fixture includes a turn exactly at merge and another one millisecond afterward. This matters because GitHub PR times can use whole seconds while local turn times include milliseconds. The example demonstrates attribution and cost reconciliation for this fixture, not timestamp accuracy beyond what the inputs report.

## Relevance to the Foundation draft

This illustrates one part of the [Foundation's proposed data model](https://www.tokeneconomics.com/projects/value-attribution-data-architecture/): mapping synthetic usage telemetry to a PR task with an explicit lifecycle. A distinct bucket preserves work that cannot safely be assigned to that PR. Post-merge usage is not automatically waste: it can be separate work.

The fixture does **not** test provider log parsing or price estimation, reconcile to billed provider cost, prove a production deployment, measure quality, or claim savings or realized value. As the [software engineering draft](https://www.tokeneconomics.com/projects/measuring-ai-value-in-software-engineering/) notes, a shipped release is a different outcome from a merged PR. This is a standalone attribution example, not a FOCUS conformance claim or portable product export.

Inspired by [TokenFlow's documented receipt example](https://vimoxshah.github.io/tokenflow/#receipts).
