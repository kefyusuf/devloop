export const DEFAULT_MAX_DIFF_CHARS = 60_000;

/**
 * Wraps untrusted content in XML boundary tags, escaping any embedded closing tag
 * so untrusted text cannot break out of its data delimiter.
 */
export function wrapUntrusted(tag: string, content: string): string {
  const closing = `</${tag}>`;
  const escaped = content.replaceAll(closing, `&lt;/${tag}&gt;`);
  return `<${tag}>\n${escaped}\n${closing}`;
}

/**
 * Truncates oversized diffs to a bounded character budget with an explicit marker.
 */
export function truncateDiff(diff: string, maxChars: number = DEFAULT_MAX_DIFF_CHARS): string {
  if (diff.length <= maxChars) return diff;
  const omitted = diff.length - maxChars;
  return `${diff.slice(0, maxChars)}\n[... truncated ${omitted} chars ...]`;
}
