import type { ChatProvider, ChatRequest, ChatResponse } from "./types.js";

export interface FakeChatProviderOptions {
  name?: string;
  model?: string;
  text?: string | ((request: ChatRequest) => string);
  finishReason?: string;
  models?: string[];
  error?: Error;
}

/** Deterministic provider for server and task tests. */
export class FakeChatProvider implements ChatProvider {
  readonly name: string;
  readonly model: string;
  readonly calls: ChatRequest[] = [];

  constructor(private readonly options: FakeChatProviderOptions = {}) {
    this.name = options.name ?? "fake";
    this.model = options.model ?? "fake-model";
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.calls.push(request);
    if (this.options.error) throw this.options.error;
    const text = typeof this.options.text === "function"
      ? this.options.text(request)
      : this.options.text ?? "译文";
    return {
      text,
      model: this.model,
      finishReason: this.options.finishReason ?? "stop",
    };
  }

  async listModels(): Promise<string[]> {
    return this.options.models ?? [this.model];
  }
}
