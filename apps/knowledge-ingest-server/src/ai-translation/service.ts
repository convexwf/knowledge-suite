import { createHash } from "node:crypto";
import { WriteQueue } from "../write-queue.js";
import {
  isValidTargetLang,
  normalizeTargetLang,
  type KnowledgeDocument,
  type TranslationBundlePart,
  type TranslationBundleResponse,
  type TranslationContent,
  type TranslationCreateRequest,
  type TranslationListResponse,
  type TranslationSourceResponse,
  type TranslationStatus,
  type TranslationSummary,
  type TranslationTaskState,
  type TranslationUnitsRequest,
  makeId,
} from "@uknowledge/knowledge-schema";
import { detectDocumentLanguage, isAlreadyTargetLanguage, sectionLanguageText, shouldTranslateText } from "./language.js";
import { TranslationContentSchema as TranslationContentValidator } from "@uknowledge/knowledge-schema";
import type { TranslationConfig } from "../config.js";
import { assertChatModelAvailable, type ChatProvider } from "../ai/provider/index.js";
import { Semaphore } from "../ai/provider/semaphore.js";
import type {
  KnowledgeStore,
  TranslationPartInput,
  TranslationPartRecord,
  TranslationRecord,
} from "../store.js";
import { planTranslation, sectionKey, type TranslationPlan, type TranslationPlanPart, type TranslationPlannerOptions } from "./planner.js";
import { parseTranslationOutput, sanitizeTranslationContent } from "./parse.js";
import { serializeTranslationSection } from "./serialize.js";
import { buildTranslationSource, TranslationSourceError } from "./source.js";
import { TranslationTaskManager } from "./task.js";

export class TranslationRequestError extends Error {
  constructor(
    readonly code:
      | "no_document"
      | "already_target_language"
      | "no_translatable_content"
      | "invalid_selection"
      | "invalid_content"
      | "section_not_found"
      | "section_not_translatable"
      | "invalid_target_lang"
      | "ai_disabled",
    message: string,
    readonly statusCode = 400
  ) {
    super(message);
    this.name = "TranslationRequestError";
  }
}

export class TranslationProviderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranslationProviderUnavailableError";
  }
}

/**
 * Writes must not silently fall back to the default language: a typo in
 * target_lang would otherwise overwrite or delete the default translation.
 */
function writeTargetLang(input: string | undefined, fallback: string): string {
  if (input !== undefined && !isValidTargetLang(input)) {
    throw new TranslationRequestError(
      "invalid_target_lang",
      `Invalid target language: ${input}`,
      400
    );
  }
  return normalizeTargetLang(input ?? fallback);
}

export interface TranslationServiceDeps {
  provider?: ChatProvider;
  onUnitsChanged?: (docId: string, targetLang: string) => void;
  config: TranslationConfig;
  tasks?: TranslationTaskManager;
  semaphore?: Semaphore;
}

export interface TranslationDocumentRef {
  itemId?: string | null;
  docId: string;
}

function sha256(input: string): string {
  return createHash("sha256").update(input, "utf-8").digest("hex");
}

function planOptions(config: TranslationConfig, override?: Partial<TranslationPlannerOptions>): TranslationPlannerOptions {
  return {
    partChars: override?.partChars ?? config.partChars,
    maxPartSections: override?.maxPartSections ?? config.maxPartSections,
    minPartChars: override?.minPartChars ?? config.minPartChars,
    oversizeSplitFactor: override?.oversizeSplitFactor ?? config.oversizeSplitFactor,
    translateHeadings: override?.translateHeadings ?? true,
  };
}

export function translationPartId(translationId: string, part: TranslationPlanPart): string {
  return `tp-${sha256(`${translationId}|${part.sourceHash}|${part.startSectionId}|${part.endSectionId}`).slice(0, 24)}`;
}

function parsePlanOptions(raw: string | null | undefined): Partial<TranslationPlannerOptions> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const result: Partial<TranslationPlannerOptions> = {};
    if (typeof value.partChars === "number") result.partChars = value.partChars;
    if (typeof value.maxPartSections === "number") result.maxPartSections = value.maxPartSections;
    if (typeof value.minPartChars === "number") result.minPartChars = value.minPartChars;
    if (typeof value.oversizeSplitFactor === "number") result.oversizeSplitFactor = value.oversizeSplitFactor;
    if (typeof value.translateHeadings === "boolean") result.translateHeadings = value.translateHeadings;
    return result;
  } catch {
    return {};
  }
}

function serializePlanOptions(options: TranslationPlannerOptions): string {
  return JSON.stringify(options);
}

function parseStoredContent(raw: string | null): TranslationContent | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const result = TranslationContentValidator.safeParse(parsed);
    return result.success ? sanitizeTranslationContent(result.data) : null;
  } catch {
    return null;
  }
}

function partRecordToInput(record: TranslationPartRecord): TranslationPartInput {
  return {
    partId: record.part_id,
    translationId: record.translation_id,
    docId: record.doc_id,
    targetLang: record.target_lang,
    partIndex: record.part_index,
    scopeSectionId: record.scope_section_id,
    startSectionId: record.start_section_id,
    endSectionId: record.end_section_id,
    startSectionIndex: record.start_section_index,
    endSectionIndex: record.end_section_index,
    sectionIds: safeJsonArray(record.section_ids_json),
    sourceHash: record.source_hash,
    sourceChars: record.source_chars,
    sourceLang: record.source_lang,
    content: parseStoredContent(record.content),
    status: record.status,
    origin: record.origin,
    attempts: record.attempts,
    error: record.error,
    editedAt: record.edited_at,
  };
}

function safeJsonArray(raw: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function headingContextAt(
  document: KnowledgeDocument,
  targetIndex: number
): { scopeSectionId: string | null; path: string[] } {
  const stack: Array<{ level: number; text: string }> = [];
  let scopeSectionId: string | null = null;
  for (let index = 0; index <= targetIndex; index += 1) {
    const section = document.sections[index];
    if (section?.type !== "heading") continue;
    const level = Math.min(Math.max(section.level ?? 2, 1), 6);
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
    const text = (section.content ?? "").trim();
    if (text) stack.push({ level, text });
    scopeSectionId = sectionKey(section, index);
  }
  return { scopeSectionId, path: stack.map((frame) => frame.text) };
}

function translatableSectionKeys(document: KnowledgeDocument, targetLang: string): string[] {
  const keys: string[] = [];
  document.sections.forEach((section, index) => {
    if (section.type === "code") return;
    const serialized = serializeTranslationSection(section);
    if (!serialized) return;
    if (!shouldTranslateText(sectionLanguageText(section), targetLang)) return;
    keys.push(sectionKey(section, index));
  });
  return keys;
}

function partStatusFromCounts(counts: {
  total: number;
  done: number;
  failed: number;
  pending: number;
  running: number;
  stale?: number;
}): TranslationStatus {
  if (counts.failed > 0) return counts.done > 0 ? "partial" : "failed";
  if (counts.pending > 0 || counts.running > 0) return counts.done > 0 ? "partial" : "planned";
  if ((counts.stale ?? 0) > 0) return counts.done > 0 ? "partial" : "stale";
  return counts.total > 0 ? "done" : "planned";
}

function withCoverageStatus(
  document: KnowledgeDocument,
  targetLang: string,
  parts: TranslationPartInput[],
  status: TranslationStatus
): TranslationStatus {
  if (status !== "done") return status;
  const covered = new Set(parts.flatMap((part) => part.sectionIds));
  return translatableSectionKeys(document, targetLang).every((key) => covered.has(key))
    ? "done"
    : "partial";
}

function translationView(record: TranslationRecord, parts: TranslationPartRecord[]): TranslationBundleResponse["translation"] {
  return {
    translationId: record.translation_id,
    status: record.status,
    model: record.model,
    promptVersion: record.prompt_version,
    planHash: record.plan_hash,
    unitCount: record.unit_count,
    completedCount: parts.filter((part) => part.status === "done").length,
    failedCount: parts.filter((part) => part.status === "failed").length,
    updatedAt: record.updated_at,
  };
}

export class TranslationService {
  private readonly unitWrites = new WriteQueue();
  readonly tasks: TranslationTaskManager;
  readonly semaphore: Semaphore;

  constructor(private readonly deps: TranslationServiceDeps) {
    this.tasks = deps.tasks ?? new TranslationTaskManager();
    this.semaphore = deps.semaphore ?? new Semaphore(deps.config.concurrency);
  }

  get model(): string {
    return this.deps.provider?.model ?? this.deps.config.model;
  }

  get enabled(): boolean {
    return this.deps.config.enabled;
  }

  health(): {
    enabled: boolean;
    defaultTargetLang: string;
    model: string;
    partChars: number;
    concurrency: number;
  } {
    return {
      enabled: this.deps.config.enabled,
      defaultTargetLang: this.deps.config.targetLang,
      model: this.model,
      partChars: this.deps.config.partChars,
      concurrency: this.deps.config.concurrency,
    };
  }

  async ensureProviderReady(): Promise<void> {
    if (!this.deps.provider) {
      throw new TranslationProviderUnavailableError("No translation model provider is configured");
    }
    try {
      await assertChatModelAvailable(this.deps.provider);
    } catch (error) {
      throw new TranslationProviderUnavailableError(
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  planFor(
    document: KnowledgeDocument,
    targetLang: string,
    override?: Partial<TranslationPlannerOptions>
  ): TranslationPlan {
    return planTranslation(document, targetLang, planOptions(this.deps.config, override));
  }

  async getBundle(
    store: KnowledgeStore,
    ref: TranslationDocumentRef,
    requestedTargetLang?: string
  ): Promise<TranslationBundleResponse> {
    const targetLang = normalizeTargetLang(requestedTargetLang ?? this.deps.config.targetLang);
    const document = await store.loadDocument(ref.docId);
    if (!document) {
      throw new TranslationRequestError("no_document", "Document not found", 404);
    }
    const translation = await store.loadTranslation(ref.docId, targetLang);
    const plan = this.planFor(document, targetLang, parsePlanOptions(translation?.plan_options_json));
    const parts = translation
      ? await store.loadTranslationParts(ref.docId, targetLang)
      : [];
    const alreadyTarget = isAlreadyTargetLanguage(document, targetLang);
    const translatedSectionIds = new Set(
      parts
        .filter((part) => (part.status === "done" || part.status === "stale") && part.content)
        .flatMap((part) => safeJsonArray(part.section_ids_json))
    );
    return {
      schemaVersion: 1,
      itemId: ref.itemId ?? null,
      docId: ref.docId,
      targetLang,
      translation: translation ? translationView(translation, parts) : null,
      missingSectionIds: translatableSectionKeys(document, targetLang)
        .filter((key) => !translatedSectionIds.has(key)),
      parts: parts.map((part): TranslationBundlePart => ({
        partId: part.part_id,
        partIndex: part.part_index,
        scopeSectionId: part.scope_section_id,
        startSectionId: part.start_section_id,
        endSectionId: part.end_section_id,
        startSectionIndex: part.start_section_index,
        endSectionIndex: part.end_section_index,
        sectionIds: safeJsonArray(part.section_ids_json),
        sourceHash: part.source_hash,
        sourceChars: part.source_chars,
        status: part.status,
        origin: part.origin,
        content: parseStoredContent(part.content),
        error: part.error,
        updatedAt: part.updated_at,
      })),
      plan: {
        unitCount: plan.unitCount,
        stale: Boolean(translation && translation.plan_hash !== plan.planHash),
        reason: alreadyTarget ? "already_target_language" : null,
      },
    };
  }

  async createTask(
    store: KnowledgeStore,
    ref: TranslationDocumentRef,
    request: TranslationCreateRequest
  ): Promise<TranslationTaskState> {
    if (!this.deps.config.enabled) {
      throw new TranslationRequestError("ai_disabled", "Translation is disabled", 404);
    }
    const provider = this.deps.provider;
    if (!provider) {
      throw new TranslationProviderUnavailableError("No translation model provider is configured");
    }
    const document = await store.loadDocument(ref.docId);
    if (!document) {
      throw new TranslationRequestError("no_document", "Document not found", 404);
    }
    const targetLang = normalizeTargetLang(request.target_lang ?? this.deps.config.targetLang);
    if (!request.force && isAlreadyTargetLanguage(document, targetLang)) {
      throw new TranslationRequestError(
        "already_target_language",
        `Document language already matches ${targetLang}`,
        409
      );
    }

    await this.ensureProviderReady();

    const existing = await store.loadTranslation(ref.docId, targetLang);
    const storedOptions = parsePlanOptions(existing?.plan_options_json);
    const planOptions: TranslationPlannerOptions = {
      partChars: request.part_chars ?? storedOptions.partChars ?? this.deps.config.partChars,
      maxPartSections: storedOptions.maxPartSections ?? this.deps.config.maxPartSections,
      minPartChars: storedOptions.minPartChars ?? this.deps.config.minPartChars,
      oversizeSplitFactor: storedOptions.oversizeSplitFactor ?? this.deps.config.oversizeSplitFactor,
      translateHeadings: request.translate_headings ?? storedOptions.translateHeadings ?? true,
    };
    const plan = this.planFor(document, targetLang, planOptions);
    if (plan.parts.length === 0) {
      throw new TranslationRequestError("no_translatable_content", "Document has no translatable sections", 400);
    }

    const translationId = existing?.translation_id ?? makeId();
    const existingParts = existing ? await store.loadTranslationParts(ref.docId, targetLang) : [];
    const existingById = new Map(existingParts.map((part) => [part.part_id, part]));
    const modelChanged = Boolean(existing && (
      existing.model !== provider.model ||
      existing.prompt_version !== this.deps.config.promptVersion
    ));
    const reusableByHash = new Map<string, TranslationPartRecord>();
    if (existing && !modelChanged) {
      for (const part of existingParts) {
        if (part.status !== "done" || !part.content) continue;
        if (!reusableByHash.has(part.source_hash)) reusableByHash.set(part.source_hash, part);
      }
    }

    const allInputs: TranslationPartInput[] = plan.parts.map((planPart) => {
      const partId = translationPartId(translationId, planPart);
      const stored = existingById.get(partId);
      if (stored) {
        const input = partRecordToInput(stored);
        if (modelChanged && input.origin !== "human") {
          return { ...input, status: "pending", content: null, error: null, attempts: 0 };
        }
        return input;
      }
      const reusable = reusableByHash.get(planPart.sourceHash);
      return {
        partId,
        translationId,
        docId: ref.docId,
        targetLang,
        partIndex: planPart.partIndex,
        scopeSectionId: planPart.scopeSectionId,
        startSectionId: planPart.startSectionId,
        endSectionId: planPart.endSectionId,
        startSectionIndex: planPart.startSectionIndex,
        endSectionIndex: planPart.endSectionIndex,
        sectionIds: planPart.sectionIds,
        sourceHash: planPart.sourceHash,
        sourceChars: planPart.sourceChars,
        sourceLang: plan.sourceLang,
        content: reusable ? parseStoredContent(reusable.content) : null,
        status: reusable ? "done" : "pending",
        origin: reusable?.origin ?? "ai",
        attempts: reusable?.attempts ?? 0,
        error: null,
      };
    });

    const selected = this.selectParts(plan, allInputs, request);
    if (selected.length === 0) {
      throw new TranslationRequestError("invalid_selection", "No translation parts match the request", 400);
    }
    if (request.force) {
      for (const part of selected) {
        if (part.origin !== "human") {
          part.content = null;
          part.status = "pending";
          part.attempts = 0;
          part.error = null;
        }
      }
    }

    const workItems = selected
      .filter((part) => part.status !== "done")
      .map((part) => ({
        part,
        plan: plan.parts[part.partIndex],
      }));
    const skipped = selected.length - workItems.length;

    const translation = await store.upsertTranslation({
      translationId,
      docId: ref.docId,
      itemId: ref.itemId ?? "",
      targetLang,
      sourceLang: plan.sourceLang,
      model: this.model,
      promptVersion: this.deps.config.promptVersion,
      planHash: plan.planHash,
      planOptionsJson: serializePlanOptions(planOptions),
      unitCount: plan.unitCount,
      status: "planned",
    });
    await store.replaceTranslationParts(translationId, allInputs);
    await store.updateTranslationAggregate(translationId, {
      status: workItems.length > 0 ? "running" : "done",
      error: null,
    });

    const { task } = this.tasks.create({
      provider,
      store,
      translation,
      targetLang,
      sourceLang: plan.sourceLang,
      items: workItems.map((item) => item),
      skipped,
      semaphore: this.semaphore,
    }, makeId());
    task.start();
    return task.toState();
  }

  async listTranslations(store: KnowledgeStore, ref: TranslationDocumentRef): Promise<TranslationListResponse> {
    const translations = await store.loadTranslationsForDoc(ref.docId);
    const summaries: TranslationSummary[] = [];
    for (const translation of translations) {
      const counts = await store.translationPartCounts(translation.translation_id);
      summaries.push({
        targetLang: translation.target_lang,
        model: translation.model,
        promptVersion: translation.prompt_version,
        status: translation.status,
        unitCount: counts.total,
        completedCount: counts.done,
        failedCount: counts.failed,
        updatedAt: translation.updated_at,
      });
    }
    return {
      docId: ref.docId,
      itemId: ref.itemId ?? translations[0]?.item_id ?? null,
      translations: summaries,
    };
  }

  async getSource(
    store: KnowledgeStore,
    ref: TranslationDocumentRef,
    options: {
      targetLang?: string;
      maxChars?: number;
      cursor?: number;
      sectionIds?: string[];
      contextChars?: number;
    } = {}
  ): Promise<TranslationSourceResponse> {
    const document = await store.loadDocument(ref.docId);
    if (!document) {
      throw new TranslationRequestError("no_document", "Document not found", 404);
    }
    try {
      return buildTranslationSource(document, ref.itemId ?? null, {
        ...options,
        targetLang: options.targetLang ?? this.deps.config.targetLang,
      });
    } catch (error) {
      if (error instanceof TranslationSourceError) {
        throw new TranslationRequestError(
          error.code,
          error.message,
          error.code === "section_not_found" ? 404 : 400
        );
      }
      throw error;
    }
  }

  /**
   * Upserts externally authored translation units. Markdown is parsed into the
   * same restricted blocks-v1 format used by the Reader; no model is called.
   */
  async saveUnits(
    store: KnowledgeStore,
    ref: TranslationDocumentRef,
    request: TranslationUnitsRequest
  ): Promise<TranslationBundleResponse> {
    const targetLang = writeTargetLang(request.target_lang, this.deps.config.targetLang);
    return this.unitWrites.run(`${ref.docId}/${targetLang}`, () => this.persistUnits(store, ref, request, targetLang));
  }

  private async persistUnits(
    store: KnowledgeStore, ref: TranslationDocumentRef, request: TranslationUnitsRequest, targetLang: string
  ): Promise<TranslationBundleResponse> {
    const document = await store.loadDocument(ref.docId);
    if (!document) {
      throw new TranslationRequestError("no_document", "Document not found", 404);
    }
    const existing = await store.loadTranslation(ref.docId, targetLang);
    const translationId = existing?.translation_id ?? makeId();
    const sectionById = new Map<string, { index: number; section: KnowledgeDocument["sections"][number] }>();
    document.sections.forEach((section, index) => {
      sectionById.set(sectionKey(section, index), { index, section });
    });

    const incomingSectionIds = new Set<string>();
    const inputs: TranslationPartInput[] = [];
    for (const unit of request.units) {
      const ids = Array.from(new Set(unit.section_ids));
      if (ids.length === 0) {
        throw new TranslationRequestError("invalid_content", "A translation unit needs at least one section", 400);
      }
      const resolved = ids.map((id) => {
        const entry = sectionById.get(id);
        if (!entry) {
          throw new TranslationRequestError("section_not_found", `Section ${id} was not found`, 404);
        }
        if (incomingSectionIds.has(id)) {
          throw new TranslationRequestError("invalid_content", `Section ${id} appears in more than one unit`, 400);
        }
        incomingSectionIds.add(id);
        return { id, ...entry };
      }).sort((a, b) => a.index - b.index);

      for (let index = 1; index < resolved.length; index += 1) {
        if (resolved[index].index !== resolved[index - 1].index + 1) {
          throw new TranslationRequestError(
            "invalid_content",
            "Sections in one translation unit must be contiguous",
            400
          );
        }
      }

      const sourceTexts = resolved.map(({ id, section }) => {
        const serialized = serializeTranslationSection(section);
        if (!serialized) {
          throw new TranslationRequestError("section_not_translatable", `Section ${id} has no translatable text`, 400);
        }
        return serialized;
      });
      const sourceText = sourceTexts.join("\n\n").trim();
      let content: TranslationContent;
      try {
        content = parseTranslationOutput(unit.markdown).content;
      } catch (error) {
        throw new TranslationRequestError(
          "invalid_content",
          error instanceof Error ? error.message : "Translation content could not be parsed",
          400
        );
      }
      const context = headingContextAt(document, resolved[0].index);
      const sourceHash = sha256(`${sourceText}\n@@scope=${context.path.join(" > ")}`);
      const startSectionId = resolved[0].id;
      const endSectionId = resolved[resolved.length - 1].id;
      const planPart: TranslationPlanPart = {
        partIndex: resolved[0].index,
        scopeSectionId: context.scopeSectionId,
        headingPath: context.path,
        startSectionId,
        endSectionId,
        startSectionIndex: resolved[0].index,
        endSectionIndex: resolved[resolved.length - 1].index,
        sectionIds: resolved.map((entry) => entry.id),
        sourceText,
        sourceHash,
        sourceChars: sourceText.length,
        hardBreakBefore: false,
      };
      inputs.push({
        partId: translationPartId(translationId, planPart),
        translationId,
        docId: ref.docId,
        targetLang,
        partIndex: resolved[0].index,
        scopeSectionId: context.scopeSectionId,
        startSectionId,
        endSectionId,
        startSectionIndex: resolved[0].index,
        endSectionIndex: resolved[resolved.length - 1].index,
        sectionIds: planPart.sectionIds,
        sourceHash,
        sourceChars: sourceText.length,
        sourceLang: detectDocumentLanguage(document),
        content,
        status: "done",
        origin: "human",
        attempts: 0,
        error: null,
        editedAt: new Date().toISOString(),
      });
    }

    const existingParts = existing ? await store.loadTranslationParts(ref.docId, targetLang) : [];
    const incomingPartIds = new Set(inputs.map((input) => input.partId));
    const kept = request.replace
      ? []
      : existingParts
        .map(partRecordToInput)
        .filter((part) => !incomingPartIds.has(part.partId) && !part.sectionIds.some((id) => incomingSectionIds.has(id)));
    const nextParts = [...kept, ...inputs];
    const plannerOptions = planOptions(this.deps.config, parsePlanOptions(existing?.plan_options_json));
    const plan = this.planFor(document, targetLang, plannerOptions);
    const model = request.model?.trim() || existing?.model || "external";
    const promptVersion = existing?.prompt_version || "external-v1";

    const translation = await store.upsertTranslation({
      translationId,
      docId: ref.docId,
      itemId: ref.itemId ?? existing?.item_id ?? "",
      targetLang,
      sourceLang: existing?.source_lang ?? plan.sourceLang,
      model,
      promptVersion,
      planHash: plan.planHash,
      planOptionsJson: serializePlanOptions(plannerOptions),
      unitCount: nextParts.length,
      status: "planned",
    });
    // The master record is already committed, even if a subsequent step fails.
    try {
      await store.replaceTranslationParts(translation.translation_id, nextParts);
      await this.updateUnitsAggregate(store, translation.translation_id, document, targetLang, nextParts);
    } finally {
      this.deps.onUnitsChanged?.(ref.docId, targetLang);
    }
    return this.getBundle(store, ref, targetLang);
  }

  async deleteUnits(
    store: KnowledgeStore,
    ref: TranslationDocumentRef,
    targetLangInput: string | undefined,
    selector: { partIds?: string[]; sectionIds?: string[] } = {}
  ): Promise<{ deleted: number; translation: TranslationBundleResponse }> {
    const targetLang = writeTargetLang(targetLangInput, this.deps.config.targetLang);
    return this.unitWrites.run(`${ref.docId}/${targetLang}`, () => this.removeUnits(store, ref, targetLang, selector));
  }

  private async removeUnits(
    store: KnowledgeStore, ref: TranslationDocumentRef, targetLang: string,
    selector: { partIds?: string[]; sectionIds?: string[] }
  ): Promise<{ deleted: number; translation: TranslationBundleResponse }> {
    const existing = await store.loadTranslation(ref.docId, targetLang);
    if (!existing) {
      return { deleted: 0, translation: await this.getBundle(store, ref, targetLang) };
    }
    const parts = await store.loadTranslationParts(ref.docId, targetLang);
    const partIds = new Set(selector.partIds ?? []);
    const sectionIds = new Set(selector.sectionIds ?? []);
    const deleteAll = partIds.size === 0 && sectionIds.size === 0;
    const remaining = deleteAll
      ? []
      : parts
        .map(partRecordToInput)
        .filter((part) => {
          if (partIds.has(part.partId)) return false;
          if (sectionIds.size > 0 && part.sectionIds.some((id) => sectionIds.has(id))) return false;
          return true;
        });
    const deleted = parts.length - remaining.length;
    if (!deleteAll && deleted === 0) {
      return { deleted, translation: await this.getBundle(store, ref, targetLang) };
    }
    if (remaining.length === 0) {
      await store.deleteTranslation(ref.docId, targetLang);
      return { deleted, translation: await this.getBundle(store, ref, targetLang) };
    }
    await store.replaceTranslationParts(existing.translation_id, remaining);
    try {
      const document = await store.loadDocument(ref.docId);
      await this.updateUnitsAggregate(store, existing.translation_id, document, targetLang, remaining);
    } finally {
      this.deps.onUnitsChanged?.(ref.docId, targetLang);
    }
    return { deleted, translation: await this.getBundle(store, ref, targetLang) };
  }

  private async updateUnitsAggregate(
    store: KnowledgeStore, translationId: string, document: KnowledgeDocument | undefined,
    targetLang: string, parts: TranslationPartInput[]
  ): Promise<void> {
    const counts = await store.translationPartCounts(translationId);
    await store.updateTranslationAggregate(translationId, {
      status: document
        ? withCoverageStatus(document, targetLang, parts, partStatusFromCounts(counts))
        : partStatusFromCounts(counts),
      unitCount: parts.length,
      error: counts.failed > 0 ? `${counts.failed} translation part(s) failed` : null,
    });
  }

  async deleteTranslation(store: KnowledgeStore, docId: string, targetLangInput?: string): Promise<boolean> {
    const targetLang = writeTargetLang(targetLangInput, this.deps.config.targetLang);
    return this.unitWrites.run(`${docId}/${targetLang}`, () => store.deleteTranslation(docId, targetLang));
  }

  async migrateDocument(store: KnowledgeStore, oldDocId: string, newDocId: string): Promise<number> {
    return store.migrateTranslations(oldDocId, newDocId);
  }

  private selectParts(
    plan: TranslationPlan,
    inputs: TranslationPartInput[],
    request: TranslationCreateRequest
  ): TranslationPartInput[] {
    if (request.part_ids && request.part_ids.length > 0) {
      const wanted = new Set(request.part_ids);
      return inputs.filter((part) => wanted.has(part.partId));
    }
    if (request.section_ids && request.section_ids.length > 0) {
      const wanted = new Set(request.section_ids);
      return inputs.filter((part) => part.sectionIds.some((sectionId) => wanted.has(sectionId)));
    }
    return inputs;
  }
}
