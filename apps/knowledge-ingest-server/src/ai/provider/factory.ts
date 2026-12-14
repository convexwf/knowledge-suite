import { AnthropicChatProvider } from "./anthropic.js";
import { OpenAiCompatibleChatProvider } from "./openai-compatible.js";
import type { ChatProvider, ChatProviderName } from "./types.js";

export interface ChatProviderFactoryConfig {
  provider: ChatProviderName;
  baseUrl: string;
  model: string;
  apiKey?: string;
  temperature: number;
  timeoutMs: number;
  allowRemote: boolean;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "host.docker.internal"]);

export function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return LOCAL_HOSTS.has(url.hostname) || url.hostname.startsWith("127.");
  } catch {
    return false;
  }
}

export function createChatProvider(config: ChatProviderFactoryConfig): ChatProvider {
  const baseUrl = config.baseUrl.trim();
  if (!baseUrl) {
    throw new Error("KNOWLEDGE_AI_BASE_URL is required for this provider");
  }
  if (!config.allowRemote && !isLocalBaseUrl(baseUrl)) {
    throw new Error(
      "Refusing to send document content to a remote model provider. " +
        "Set KNOWLEDGE_AI_ALLOW_REMOTE=true to allow it."
    );
  }

  switch (config.provider) {
    case "ollama":
      return new OpenAiCompatibleChatProvider({
        name: "ollama",
        baseUrl,
        model: config.model,
        apiKey: config.apiKey,
        temperature: config.temperature,
        timeoutMs: config.timeoutMs,
        extraBody: { options: { num_ctx: 8192 } },
      });
    case "openai-compatible":
      return new OpenAiCompatibleChatProvider({
        name: "openai-compatible",
        baseUrl,
        model: config.model,
        apiKey: config.apiKey,
        temperature: config.temperature,
        timeoutMs: config.timeoutMs,
      });
    case "anthropic":
      return new AnthropicChatProvider({
        baseUrl,
        model: config.model,
        apiKey: config.apiKey,
        temperature: config.temperature,
        timeoutMs: config.timeoutMs,
      });
    default:
      throw new Error(`Unknown AI provider: ${String(config.provider)}`);
  }
}

export async function assertChatModelAvailable(provider: ChatProvider): Promise<string[]> {
  if (!provider.listModels) return [];
  const models = await provider.listModels();
  if (!models.includes(provider.model)) {
    throw new Error(
      `Model "${provider.model}" is not available from ${provider.name}. Available: ${models.join(", ") || "(none)"}`
    );
  }
  return models;
}
