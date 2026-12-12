/**
 * Canonical JSON serialization for deterministic hashing (R26d + Issue #6):
 * - Primitives / null: matches JSON.stringify (top-level undefined -> 'null').
 * - Date: serialized as ISO-8601 string via toISOString().
 * - Arrays: preserves element order; undefined elements serialize as 'null' (JSON.stringify semantics).
 * - Objects: keys sorted lexicographically; properties with undefined value are omitted (JSON.stringify semantics).
 * - Circular references: throws TypeError instead of overflowing the call stack.
 */
function serializeCanonical(value: unknown, ancestors: Set<object>): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (ancestors.has(value)) {
    throw new TypeError('canonicalJson: circular reference detected');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => serializeCanonical(item, ancestors)).join(',')}]`;
    }
    const obj = value as Record<string, unknown>;
    const entries: string[] = [];
    for (const k of Object.keys(obj).sort()) {
      if (obj[k] === undefined) continue;
      entries.push(`${JSON.stringify(k)}:${serializeCanonical(obj[k], ancestors)}`);
    }
    return `{${entries.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalJson(value: unknown): string {
  return serializeCanonical(value, new Set<object>());
}
