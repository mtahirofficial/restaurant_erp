import type { BranchSummary } from '@restaurant/types';

export function formatBranchLabel(branch: BranchSummary): string {
  return branch.name.trim();
}

export * from './precision.js';
export * from './offline-auth.js';
export * from './pos.js';
export * from './printing.js';
export * from './inventory-units.js';
export * from './cloud-invoice.js';
