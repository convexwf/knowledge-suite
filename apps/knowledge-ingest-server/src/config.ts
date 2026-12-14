import { resolve } from "node:path";

export type SearchMode = "off" | "fts" | "hybrid";
export type EmbeddingProvider = "none" | "ollama";
export type AiProviderName = "ollama" | "openai-compatible" | "anthropic";

export interface ChatConfig {
  enabled: boolean;
  provider: AiProviderName;
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature: number;
  timeoutMs: number;
  concurrency: number;
  allowRemote: boolean;
}

export interface TranslationConfig {
  enabled: boolean;
  targetLang: string;
  model: string;
  partChars: number;
  maxPartSections: number;
  minPartChars: number;
  oversizeSplitFactor: number;
  concurrency: number;
  promptVersion: string;
}

export interface EmbeddingConfig {
  provider: EmbeddingProvider;
  baseUrl: string;
  model: string;
  dim: number;
  batchSize: number;
  timeoutMs: number;
}

export interface SyncConfig {
  enabled: boolean;
  sourceUrl: string;
  sourceToken: string;
  at: string;
  timeoutMs: number;
}

export interface ServerConfig {
  categories: string[];
  host: string;
  port: number;
  token: string;
  storeRoot: string;
  fetchTimeoutMs: number;
  maxHtmlBytes: number;
  maxImportBytes: number;
  githubToken?: string;
  githubApiUrl?: string;
  maxGithubFiles?: number;
  maxGithubMarkdownBytes?: number;
  maxGithubAssetReferences?: number;
  maxGithubAssetBytes?: number;
  search?: SearchMode;
  embeddings?: EmbeddingConfig;
  chat?: ChatConfig;
  translation?: TranslationConfig;
  sync?: SyncConfig;
}

export function loadConfig(): ServerConfig {
  const chat = parseChatConfig();
  return {
    categories: parseCategories(process.env.KNOWLEDGE_CATEGORIES),
    host: process.env.KNOWLEDGE_HOST ?? "127.0.0.1",
    port: Number(process.env.KNOWLEDGE_PORT ?? 18765),
    token: process.env.KNOWLEDGE_TOKEN ?? "dev-token",
    storeRoot: resolve(process.env.KNOWLEDGE_STORE ?? "knowledge-store"),
    fetchTimeoutMs: Number(process.env.KNOWLEDGE_FETCH_TIMEOUT_MS ?? 15000),
    maxHtmlBytes: Number(process.env.KNOWLEDGE_MAX_HTML_BYTES ?? 10 * 1024 * 1024),
    maxImportBytes: Number(process.env.KNOWLEDGE_MAX_IMPORT_BYTES ?? 100 * 1024 * 1024),
    githubToken: process.env.KNOWLEDGE_GITHUB_TOKEN || undefined,
    githubApiUrl: process.env.GITHUB_API_URL ?? "https://api.github.com",
    maxGithubFiles: Number(process.env.KNOWLEDGE_MAX_GITHUB_FILES ?? 100),
    maxGithubMarkdownBytes: Number(process.env.KNOWLEDGE_MAX_GITHUB_MARKDOWN_BYTES ?? 5 * 1024 * 1024),
    maxGithubAssetReferences: Number(process.env.KNOWLEDGE_MAX_GITHUB_ASSET_REFERENCES ?? 500),
    maxGithubAssetBytes: Number(process.env.KNOWLEDGE_MAX_GITHUB_ASSET_BYTES ?? 20 * 1024 * 1024),
    search: parseSearchMode(process.env.KNOWLEDGE_SEARCH),
    embeddings: parseEmbeddingConfig(),
    chat,
    translation: parseTranslationConfig(chat),
    sync: parseSyncConfig()
  };
}

function parseCategories(value: string | undefined): string[] {
  const categories = [...new Set((value ?? "default,bot")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean))];
  if (categories.length === 0 || !categories.includes("default")) {
    throw new Error("KNOWLEDGE_CATEGORIES must register the required 'default' category");
  }
  for (const category of categories) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(category)) {
      throw new Error(`Invalid category '${category}' in KNOWLEDGE_CATEGORIES; use lowercase slugs`);
    }
  }
  return ["default", ...categories.filter((category) => category !== "default")];
}

function parseSearchMode(value: string | undefined): SearchMode {
  const normalized = (value ?? "fts").trim().toLowerCase();
  return normalized === "off" || normalized === "hybrid" ? normalized : "fts";
}

function parseEmbeddingConfig(): EmbeddingConfig {
  const provider = (process.env.KNOWLEDGE_EMBEDDINGS ?? "none").trim().toLowerCase();
  return {
    provider: provider === "ollama" ? "ollama" : "none",
    baseUrl: process.env.KNOWLEDGE_EMBEDDING_BASE_URL ?? "http://127.0.0.1:11434",
    model: process.env.KNOWLEDGE_EMBEDDING_MODEL ?? "bge-m3",
    dim: positiveInt(process.env.KNOWLEDGE_EMBEDDING_DIM, 1024),
    batchSize: positiveInt(process.env.KNOWLEDGE_EMBEDDING_BATCH_SIZE, 16),
    timeoutMs: positiveInt(process.env.KNOWLEDGE_EMBEDDING_TIMEOUT_MS, 60000)
  };
}

function parseChatConfig(): ChatConfig {
  const rawProvider = (process.env.KNOWLEDGE_AI_PROVIDER ?? "ollama").trim().toLowerCase();
  if (rawProvider !== "ollama" && rawProvider !== "openai-compatible" && rawProvider !== "anthropic") {
    throw new Error(`Unknown KNOWLEDGE_AI_PROVIDER '${rawProvider}'`);
  }
  const provider = rawProvider;
  const defaultBaseUrl = provider === "anthropic"
    ? "https://api.anthropic.com"
    : provider === "openai-compatible"
      ? ""
      : "http://127.0.0.1:11434";
  const baseUrl = process.env.KNOWLEDGE_AI_BASE_URL
    ?? process.env.KNOWLEDGE_AI_OLLAMA_BASE_URL
    ?? defaultBaseUrl;
  const apiKey = process.env.KNOWLEDGE_AI_API_KEY
    ?? process.env.KNOWLEDGE_AI_OLLAMA_API_KEY
    ?? undefined;
  return {
    enabled: process.env.KNOWLEDGE_AI_ENABLED === "true",
    provider,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    model: process.env.KNOWLEDGE_AI_MODEL
      ?? process.env.KNOWLEDGE_AI_OLLAMA_MODEL
      ?? "qwen2.5:7b",
    temperature: positiveNumber(process.env.KNOWLEDGE_AI_TEMPERATURE, 0.2),
    timeoutMs: positiveInt(process.env.KNOWLEDGE_AI_TIMEOUT_MS ?? process.env.KNOWLEDGE_AI_OLLAMA_TIMEOUT_MS, 120000),
    concurrency: positiveInt(process.env.KNOWLEDGE_AI_CONCURRENCY, 1),
    allowRemote: process.env.KNOWLEDGE_AI_ALLOW_REMOTE === "true"
  };
}

function parseTranslationConfig(chat: ChatConfig): TranslationConfig {
  return {
    enabled: process.env.KNOWLEDGE_TRANSLATION_ENABLED !== "false",
    targetLang: process.env.KNOWLEDGE_TRANSLATION_TARGET_LANG ?? "zh-CN",
    model: process.env.KNOWLEDGE_TRANSLATION_MODEL || chat.model,
    partChars: positiveInt(process.env.KNOWLEDGE_TRANSLATION_PART_CHARS, 2200),
    maxPartSections: positiveInt(process.env.KNOWLEDGE_TRANSLATION_MAX_PART_SECTIONS, 8),
    minPartChars: positiveInt(process.env.KNOWLEDGE_TRANSLATION_MIN_PART_CHARS, 300),
    oversizeSplitFactor: positiveNumber(process.env.KNOWLEDGE_TRANSLATION_OVERSIZE_SPLIT_FACTOR, 1.8),
    concurrency: positiveInt(process.env.KNOWLEDGE_TRANSLATION_CONCURRENCY, 1),
    promptVersion: process.env.KNOWLEDGE_TRANSLATION_PROMPT_VERSION ?? "tr-v2"
  };
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

function parseSyncConfig(): SyncConfig | undefined {
  const sourceUrl = (process.env.KNOWLEDGE_SYNC_SOURCE_URL ?? "").trim();
  const sourceToken = (process.env.KNOWLEDGE_SYNC_SOURCE_TOKEN ?? "").trim();
  if (!sourceUrl && !sourceToken) return undefined;
  return {
    enabled: Boolean(sourceUrl && sourceToken),
    sourceUrl,
    sourceToken,
    at: parseSyncAt(process.env.KNOWLEDGE_SYNC_AT),
    timeoutMs: positiveInt(process.env.KNOWLEDGE_SYNC_TIMEOUT_MS, 300000)
  };
}

function parseSyncAt(value: string | undefined): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec((value ?? "").trim());
  return match ? `${match[1]}:${match[2]}` : "19:00";
}
