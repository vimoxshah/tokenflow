import assert from 'node:assert/strict';
import test from 'node:test';
import { BRANCH_RECEIPT_COPY, BRANCH_RECEIPT_TITLE, renderBranchReceiptMarkdown } from '../src/ui/branch-receipt.js';

test('a copied dashboard branch receipt carries its estimate scope outside the UI', () => {
  const branch = {
    key: 'demo/feature', cost: 16, contextShare: null, sessions: 1, turns: 2,
    models: [], subagentShare: null, subagentTurns: 0, vsMedian: null, maxPrompt: null,
  };
  const markdown = renderBranchReceiptMarkdown(branch, { repo: 'example/demo', pricingVersion: 'test-prices' });
  assert.equal(BRANCH_RECEIPT_COPY, 'Copy branch receipt');
  assert.equal(BRANCH_RECEIPT_TITLE, 'Branch cost receipt');
  assert.match(markdown, /^> \*\*Branch cost receipt\.\*\* Branch estimate only\. Not verified against a pull request or bounded by a merge\./);
  assert.match(markdown, /Estimated spend \| \*\*\$16\.00\*\*/);
  assert.match(markdown, /price table test-prices/);
});
