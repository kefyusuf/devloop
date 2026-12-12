import { z } from 'zod';

export const SEVERITY_ORDER = ['critical', 'required', 'optional', 'nit', 'fyi'] as const;
export const FindingSeverity = z.enum(SEVERITY_ORDER);

export const FindingSchema = z.object({
  id: z.string(), stage: z.string(), category: z.string(), severity: FindingSeverity,
  confidence: z.number().min(0).max(1),
  evidence: z.object({ file: z.string(), line: z.number().int().optional(), mutantId: z.string().optional() }),
  suggestion: z.string().optional(),
  corroborated: z.boolean().default(false),
});
export type Finding = z.infer<typeof FindingSchema>;

export const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export const SafeIdSchema = z
  .string()
  .regex(SAFE_ID_PATTERN, 'Geçersiz kimlik: yalnızca [a-zA-Z0-9._-] (1-128 karakter, alfanümerik başlangıç) izin verilir')
  .refine((v) => !v.includes('..'), { message: 'Geçersiz kimlik: ".." içeremez' });

export function assertSafeId(value: string, label = 'id'): string {
  const parsed = SafeIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Geçersiz ${label}: ${value} (${parsed.error.issues[0]?.message ?? 'biçim hatası'})`);
  }
  return parsed.data;
}

export const TaskSpecSchema = z.object({
  id: SafeIdSchema, description: z.string(),
  acceptanceCriteria: z.array(z.string()).min(1),
  filesScope: z.array(z.string()).default([]),
});
export type TaskSpec = z.infer<typeof TaskSpecSchema>;

export const ArtifactSchema = z.object({
  diff: z.string(), intent: z.string(),
  rejectedAlternatives: z.array(z.string()), testEvidence: z.string(),
  files: z.array(z.object({ path: z.string(), content: z.string() })),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const DecisionReason = z.enum(['false-positive', 'fixed-later', 'wrong-severity', 'real-issue-accepted', 'stale-lesson']);
export type DecisionReason = z.infer<typeof DecisionReason>;
