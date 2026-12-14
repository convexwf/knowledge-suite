import type { ChatProvider, ChatRequest, ChatResponse, ChatUsage } from "./types.js";

export interface OpenAiCompatibleConfig {
  name: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  temperature: number;
  timeoutMs: number;
  extraBody?: Record<string, unknown>;
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: { content?: string };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

interface ModelsResponse {
  data?: Array<{ id?: string }>;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function chatEndpoint(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  return base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}

function modelsEndpoint(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
}

function normalizeFinishReason(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value === "length" || value === "max_tokens") return "length";
  if (value === "content_filter") return "content_filter";
  if (value === "stop" || value === "end_turn") return "stop";
  return value;
}

function usageFromResponse(usage: ChatCompletionResponse["usage"]): ChatUsage | undefined {
  if (!usage) return undefined;
  return {
    ...(usage.prompt_tokens != null ? { inputTokens: usage.prompt_tokens } : {}),
    ...(usage.completion_tokens != null ? { outputTokens: usage.completion_tokens } : {}),
  };
}

/** OpenAI-compatible chat completions client. Ollama, vLLM, LM Studio and hosted gateways share this shape. */
export class OpenAiCompatibleChatProvider implements ChatProvider {
  readonly name: string;
  readonly model: string;

  constructor(private readonly config: OpenAiCompatibleConfig) {
    this.name = config.name;
    this.model = config.model;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;
    const response = await fetch(chatEndpoint(this.config.baseUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: this.config.model,
        temperature: request.temperature ?? this.config.temperature,
        max_tokens: request.maxTokens,
        messages: [
          { role: "system", content: request.system },
          { role: "user", content: request.user },
        ],
        ...(request.json ? { response_format: { type: "json_object" } } : {}),
        ...(this.config.extraBody ?? {}),
      }),
      signal,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`${this.name} chat failed (${response.status}): ${body.slice(0, 500)}`);
    }

    const data = (await response.json()) as ChatCompletionResponse;
    const text = data.choices?.[0]?.message?.content?.trim() ?? "";
    if (!text) throw new Error(`${this.name} returned an empty response`);

    return {
      text,
      model: this.config.model,
      finishReason: normalizeFinishReason(data.choices?.[0]?.finish_reason),
      usage: usageFromResponse(data.usage),
    };
  }

  async listModels(): Promise<string[]> {
    const response = await fetch(modelsEndpoint(this.config.baseUrl), {
      method: "GET",
      headers: {
        ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(Math.min(this.config.timeoutMs, 10000)),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`${this.name} model list failed (${response.status}): ${body.slice(0, 300)}`);
    }
    const data = (await response.json()) as ModelsResponse;
    return (data.data ?? [])
      .map((entry) => entry.id)
      .filter((id): id is string => Boolean(id));
  }
}
