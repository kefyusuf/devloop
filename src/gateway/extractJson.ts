// R12 (faz 3 T6) + Issue #7: Balanced JSON extraction immune to prefix brackets
// like `[Note] {...}` and triple backticks embedded inside JSON string literals.
export const MAX_JSON_RETRIES = 2;

function tryParseBalancedJson(text: string): { ok: true; value: unknown } | { ok: false } {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') continue;
    const open = ch;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === open) {
        depth++;
      } else if (c === close) {
        depth--;
        if (depth === 0) {
          const slice = text.slice(i, j + 1);
          try {
            return { ok: true, value: JSON.parse(slice) };
          } catch {
            break; // e.g. `[Note]` is not valid JSON — advance outer scanner to next `{` or `[`
          }
        }
      }
    }
  }
  return { ok: false };
}

export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch { /* fall through to fence/balanced extraction */ }

  // Strip outer markdown fence if wrapped from first ``` to last ``` (handles fences inside JSON strings)
  const firstFence = trimmed.indexOf('```');
  const lastFence = trimmed.lastIndexOf('```');
  if (firstFence !== -1 && lastFence > firstFence) {
    const lineEnd = trimmed.indexOf('\n', firstFence + 3);
    const inner = (lineEnd !== -1 && lineEnd < lastFence)
      ? trimmed.slice(lineEnd + 1, lastFence).trim()
      : trimmed.slice(firstFence + 3, lastFence).trim();
    try {
      return JSON.parse(inner);
    } catch {
      const fromInner = tryParseBalancedJson(inner);
      if (fromInner.ok) return fromInner.value;
    }
  }

  const balanced = tryParseBalancedJson(trimmed);
  if (balanced.ok) return balanced.value;

  return JSON.parse(trimmed);
}
