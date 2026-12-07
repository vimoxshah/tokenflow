import { renderReceiptMarkdown } from '../analytics/receipt.js';

export const BRANCH_RECEIPT_TITLE = 'Branch cost receipt';
export const BRANCH_RECEIPT_COPY = 'Copy branch receipt';
export const BRANCH_RECEIPT_SCOPE = 'Branch estimate only. Not verified against a pull request or bounded by a merge.';

/**
 * Keep the scope with copied Markdown, where the dashboard's UI notice is no
 * longer visible. The financial estimates are unchanged.
 * @param {Parameters<typeof renderReceiptMarkdown>[0]} branch
 * @param {Parameters<typeof renderReceiptMarkdown>[1]} [options]
 */
export function renderBranchReceiptMarkdown(branch, options) {
  return `> **${BRANCH_RECEIPT_TITLE}.** ${BRANCH_RECEIPT_SCOPE}\n\n${renderReceiptMarkdown(branch, options)}`;
}
