import type { ChatProvider, ChatRequest, ChatResponse } from "./types.js";

export interface AnthropicConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  temperature: number;
  timeoutMs: number;
}

interface AnthropicMessageResponse {
  content?: Array<{ type?: string; text?: string }>;
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

interface AnthropicModelsResponse {
  data?: Array<{ id?: string }>;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function endpoint(baseUrl: string, path: string): string {
  const base = normalizeBaseUrl(baseUrl);
  return base.endsWith("/v1") ? `${base}${path.slice(4)}` : `${base}${path}`;
}

export class AnthropicChatProvider implements ChatProvider {
  readonly name = "anthropic";
  readonly model: string;

  constructor(private readonly config: AnthropicConfig) {
    this.model = config.model;
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(this.config.apiKey ? { "x-api-key": this.config.apiKey } : {}),
    };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;
    const response = await fetch(endpoint(this.config.baseUrl, "/v1/messages"), {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        model: this.config.model,
        max_tokens: request.maxTokens ?? 4096,
        temperature: request.temperature ?? this.config.temperature,
        system: request.system,
        messages: [{ role: "user", content: request.user }],
      }),
      signal,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`anthropic chat failed (${response.status}): ${body.slice(0, 500)}`);
    }

    const data = (await response.json()) as AnthropicMessageResponse;
    const text = (data.content ?? [])
      .filter((block) => block.type === "text" && block.text)
      .map((block) => block.text)
      .join("")
      .trim();
    if (!text) throw new Error("anthropic returned an empty response");

    return {
      text,
      model: this.config.model,
      finishReason: data.stop_reason === "max_tokens" ? "length" : data.stop_reason === "end_turn" ? "stop" : data.stop_reason,
      usage: data.usage
        ? {
            ...(data.usage.input_tokens != null ? { inputTokens: data.usage.input_tokens } : {}),
            ...(data.usage.output_tokens != null ? { outputTokens: data.usage.output_tokens } : {}),
          }
        : undefined,
    };
  }

  async listModels(): Promise<string[]> {
    const response = await fetch(endpoint(this.config.baseUrl, "/v1/models"), {
      method: "GET",
      headers: this.headers(),
      signal: AbortSignal.timeout(Math.min(this.config.timeoutMs, 10000)),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`anthropic model list failed (${response.status}): ${body.slice(0, 300)}`);
    }
    const data = (await response.json()) as AnthropicModelsResponse;
    return (data.data ?? [])
      .map((entry) => entry.id)
      .filter((id): id is string => Boolean(id));
  }
}
