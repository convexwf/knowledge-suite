export interface ChatRequest {
  system: string;
  user: string;
  temperature?: number;
  maxTokens?: number;
  json?: boolean;
  signal?: AbortSignal;
}

export interface ChatUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface ChatResponse {
  text: string;
  model: string;
  finishReason?: string;
  usage?: ChatUsage;
}

export interface ChatProvider {
  readonly name: string;
  readonly model: string;
  chat(request: ChatRequest): Promise<ChatResponse>;
  listModels?(): Promise<string[]>;
}

export type ChatProviderName = "ollama" | "openai-compatible" | "anthropic";
