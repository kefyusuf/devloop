import type { Finding } from '../contracts/schemas.js';
import { SEVERITY_ORDER } from '../contracts/schemas.js';

/**
 * Dedupe key: file:line:category (plus mutantId when present so distinct survived
 * mutants on the same line are preserved as separate findings — Issue #8).
 */
export const findingKey = (f: Finding): string => (
  f.evidence.mutantId
    ? `${f.evidence.file}:${f.evidence.line ?? '-'}:${f.category}:${f.evidence.mutantId}`
    : `${f.evidence.file}:${f.evidence.line ?? '-'}:${f.category}`
);

/** Severity rank index in SEVERITY_ORDER; smaller value is more severe. */
export const severityRank = (f: Finding): number => SEVERITY_ORDER.indexOf(f.severity);
