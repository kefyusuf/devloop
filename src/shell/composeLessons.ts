import { REVIEWER_DERSI_YOK, REVIEWER_PLAYBOOK_YOK } from './sentinels.js';

const REVIEWER_SENTINELS = new Set<string>([REVIEWER_DERSI_YOK, REVIEWER_PLAYBOOK_YOK]);

export interface LessonsSource { reviewerContext(): string }

/**
 * Composes multiple reviewer lesson/playbook sources line-by-line, filtering only
 * blank lines and exact sentinel lines so legitimate lessons containing "yok."
 * (e.g. "- Null kontrolü yok.") are preserved (Issue #8).
 */
export function composeReviewerLessons(sources: LessonsSource[]): { reviewerContext(): string } {
  return {
    reviewerContext: () => {
      const lines = sources
        .flatMap((s) => s.reviewerContext().split('\n'))
        .filter((l) => {
          const trimmed = l.trim();
          return trimmed.length > 0 && !REVIEWER_SENTINELS.has(trimmed);
        });
      return lines.length === 0 ? REVIEWER_DERSI_YOK : lines.join('\n');
    },
  };
}
