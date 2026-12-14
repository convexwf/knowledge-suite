import { z } from "zod";

// ── Translation domain ────────────────────────────────────────────────────

export type TranslationStatus =
  | "planned"
  | "running"
  | "partial"
  | "done"
  | "failed"
  | "cancelled"
  | "stale";

export type TranslationPartStatus = "pending" | "running" | "done" | "failed" | "stale";

export const TRANSLATION_CONTENT_FORMAT = "blocks-v1" as const;

const TranslationTextSchema = z.string().min(1).max(20_000);

const TranslationListItemSchema = z.union([
  TranslationTextSchema,
  z.object({
    t: TranslationTextSchema,
    items: z.array(TranslationTextSchema).max(200).optional(),
  }),
]);

export const TranslationBlockSchema = z.discriminatedUnion("k", [
  z.object({ k: z.literal("h"), lvl: z.number().int().min(1).max(6), t: TranslationTextSchema }),
  z.object({ k: z.literal("p"), t: TranslationTextSchema }),
  z.object({ k: z.literal("bq"), t: TranslationTextSchema }),
  z.object({ k: z.literal("cap"), t: TranslationTextSchema }),
  z.object({ k: z.literal("ul"), items: z.array(TranslationListItemSchema).min(1).max(500) }),
  z.object({ k: z.literal("table"), rows: z.array(z.array(TranslationTextSchema)).min(1).max(500) }),
]);

export type TranslationBlock = z.infer<typeof TranslationBlockSchema>;

export const TranslationContentSchema = z.object({
  v: z.literal(1),
  blocks: z.array(TranslationBlockSchema).min(1).max(1_000),
});

export type TranslationContent = z.infer<typeof TranslationContentSchema>;

export interface TranslationRecordView {
  translationId: string;
  status: TranslationStatus;
  model: string;
  promptVersion: string;
  planHash: string;
  unitCount: number;
  completedCount: number;
  failedCount: number;
  updatedAt: string;
}

export interface TranslationBundlePart {
  partId: string;
  partIndex: number;
  scopeSectionId: string | null;
  startSectionId: string;
  endSectionId: string;
  startSectionIndex: number;
  endSectionIndex: number;
  sectionIds: string[];
  sourceHash: string;
  sourceChars: number;
  status: TranslationPartStatus;
  origin: "ai" | "human";
  content: TranslationContent | null;
  error: string | null;
  updatedAt: string;
}

export type TranslationPlanReason = "no_document" | "already_target_language" | "ai_disabled";

export interface TranslationPlanView {
  unitCount: number;
  stale: boolean;
  reason: TranslationPlanReason | null;
}

export interface TranslationBundleResponse {
  schemaVersion: 1;
  itemId: string | null;
  docId: string;
  targetLang: string;
  translation: TranslationRecordView | null;
  parts: TranslationBundlePart[];
  missingSectionIds: string[];
  plan: TranslationPlanView;
}

export const TranslationCreateRequestSchema = z.object({
  target_lang: z.string().trim().min(2).max(32).optional(),
  section_ids: z.array(z.string().min(1)).max(5_000).optional(),
  part_ids: z.array(z.string().min(1)).max(5_000).optional(),
  force: z.boolean().optional().default(false),
  model: z.string().trim().min(1).max(200).optional(),
  part_chars: z.number().int().min(200).max(20_000).optional(),
  translate_headings: z.boolean().optional().default(true),
});

export type TranslationCreateRequest = z.infer<typeof TranslationCreateRequestSchema>;

export const TranslationUnitInputSchema = z.object({
  section_ids: z.array(z.string().trim().min(1)).min(1).max(200),
  markdown: z.string().trim().min(1).max(200_000),
});

export const TranslationUnitsRequestSchema = z.object({
  target_lang: z.string().trim().min(2).max(32).optional(),
  units: z.array(TranslationUnitInputSchema).min(1).max(500),
  replace: z.boolean().optional().default(false),
  model: z.string().trim().min(1).max(200).optional(),
});

export type TranslationUnitsRequest = z.infer<typeof TranslationUnitsRequestSchema>;

export interface TranslationSummary {
  targetLang: string;
  model: string;
  promptVersion: string;
  status: TranslationStatus;
  unitCount: number;
  completedCount: number;
  failedCount: number;
  updatedAt: string;
}

export interface TranslationListResponse {
  docId: string;
  itemId: string | null;
  translations: TranslationSummary[];
}

export interface TranslationSourceSection {
  sectionId: string;
  index: number;
  type: string;
  level: number | null;
  headingPath: string[];
  sourceChars: number;
  markdown: string;
}

export interface TranslationSourceOutlineEntry {
  sectionId: string;
  index: number;
  level: number;
  title: string;
}

export interface TranslationSourceResponse {
  schemaVersion: 1;
  docId: string;
  itemId: string | null;
  sourceLang: string | null;
  targetLang: string;
  totalSections: number;
  totalChars: number;
  complete: boolean;
  nextCursor: string | null;
  outline: TranslationSourceOutlineEntry[];
  contextBefore: string;
  sections: TranslationSourceSection[];
}

export type TranslationTaskStatus =
  | "running"
  | "paused"
  | "cancelling"
  | "cancelled"
  | "done"
  | "partial"
  | "failed";

export interface TranslationTaskState {
  task_id: string;
  kind: "translation";
  doc_id: string;
  target_lang: string;
  status: TranslationTaskStatus;
  total: number;
  skipped: number;
  completed: number;
  failed: number;
  current_part_index: number | null;
  current_section_id: string | null;
  plan_hash: string;
  replaced: string | null;
}

export const TRANSLATION_TARGET_LANGS = ["zh-CN", "zh-TW", "ja", "en"] as const;

const TARGET_LANG_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/;

export function isValidTargetLang(input: string | undefined | null): boolean {
  return TARGET_LANG_PATTERN.test((input ?? "").trim().toLowerCase());
}

export function normalizeTargetLang(input: string | undefined | null): string {
  const value = (input ?? "zh-CN").trim().toLowerCase();
  if (!isValidTargetLang(value)) return "zh-cn";
  return value;
}

export function normalizeLanguageTag(input: string | undefined | null): string | null {
  const value = (input ?? "").trim().toLowerCase();
  if (!value) return null;
  const [primary] = value.split(/[-_]/);
  return primary || null;
}
