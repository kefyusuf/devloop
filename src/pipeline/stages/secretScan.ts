import { randomUUID } from 'node:crypto';
import type { ReviewStage, ReviewContext, StageResult } from '../../contracts/review.js';
import type { Finding } from '../../contracts/schemas.js';

// High-precision secret patterns (global flag to capture multiple secrets per file/line)
const PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['anthropic-api-key', /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g],
  ['openai-api-key', /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{20,}\b/g],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g],
  ['stripe-key', /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g],
  ['pem-private-key', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g],
  ['db-uri-credentials', /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@"']+:[^@\s"'`]+@[^\s"'`]+/gi],
  ['jwt-token', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ['generic-secret-assignment', /(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][A-Za-z0-9_\-./+=]{16,}["']/gi],
];

interface ScannableLine {
  file: string;
  line: number;
  text: string;
}

const HUNK_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function extractDiffAddedLines(diff: string): ScannableLine[] {
  if (!diff) return [];
  const rawLines = diff.split(/\r?\n/);
  const looksLikeUnifiedDiff = rawLines.some(
    (l) => l.startsWith('+++ ') || l.startsWith('--- ') || HUNK_RE.test(l) || /^[+-]/.test(l),
  );

  if (!looksLikeUnifiedDiff) {
    return rawLines.map((text, idx) => ({ file: '(diff)', line: idx + 1, text }));
  }

  const out: ScannableLine[] = [];
  let currentFile = '(diff)';
  let currentLine = 0;

  for (const raw of rawLines) {
    if (raw.startsWith('+++ ')) {
      const target = raw.slice(4).trim().split('\t')[0] ?? '(diff)';
      currentFile = target === '/dev/null' ? '(diff)' : target.replace(/^b\//, '');
      continue;
    }
    if (raw.startsWith('--- ')) {
      continue;
    }
    const hunk = HUNK_RE.exec(raw);
    if (hunk) {
      currentLine = Number.parseInt(hunk[1], 10);
      continue;
    }
    if (raw.startsWith('+')) {
      const lineNo = currentLine > 0 ? currentLine : out.length + 1;
      out.push({ file: currentFile, line: lineNo, text: raw.slice(1) });
      if (currentLine > 0) currentLine++;
    } else if (raw.startsWith('-')) {
      // Removed lines never advance new-file line number and are never flagged (cleaning up secrets is allowed).
      continue;
    } else if (raw.startsWith(' ') && currentLine > 0) {
      currentLine++;
    }
  }
  return out;
}

function scanLines(lines: readonly ScannableLine[], stageName: string, seen: Set<string>): Finding[] {
  const findings: Finding[] = [];
  for (const entry of lines) {
    for (const [name, pattern] of PATTERNS) {
      const re = new RegExp(pattern.source, pattern.flags);
      let match: RegExpExecArray | null;
      while ((match = re.exec(entry.text)) !== null) {
        const key = `${entry.file}:${entry.line}:${name}:${match.index}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({
          id: randomUUID(),
          stage: stageName,
          category: 'secret',
          severity: 'critical',
          confidence: 0.9,
          evidence: { file: entry.file, line: entry.line },
          suggestion: `Olası sırr kalıbı (${name}); değeri vault/ortam değişkenine taşı.`,
          corroborated: false,
        });
      }
    }
  }
  return findings;
}

export class SecretScanStage implements ReviewStage {
  readonly name = 'secret-scan';
  readonly kind = 'gate' as const;

  async evaluate(ctx: ReviewContext): Promise<StageResult> {
    const t0 = Date.now();
    try {
      const seen = new Set<string>();
      const diffLines = extractDiffAddedLines(ctx.artifact.diff);
      const findings = scanLines(diffLines, this.name, seen);

      for (const file of ctx.artifact.files) {
        const fileLines: ScannableLine[] = file.content
          .split(/\r?\n/)
          .map((text, idx) => ({ file: file.path, line: idx + 1, text }));
        findings.push(...scanLines(fileLines, this.name, seen));
      }

      return { status: findings.length === 0 ? 'pass' : 'fail', findings, durationMs: Date.now() - t0 };
    } catch (e) {
      return { status: 'error', findings: [], durationMs: Date.now() - t0, errorMessage: String(e) };
    }
  }
}
