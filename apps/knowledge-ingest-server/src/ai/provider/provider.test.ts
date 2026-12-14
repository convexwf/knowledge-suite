import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicChatProvider } from "./anthropic.js";
import { createChatProvider, assertChatModelAvailable } from "./factory.js";
import { FakeChatProvider } from "./fake.js";
import { OpenAiCompatibleChatProvider } from "./openai-compatible.js";

describe("chat providers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("maps OpenAI-compatible requests and finish reasons", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        choices: [{ message: { content: " translated " }, finish_reason: "length" }],
        usage: { prompt_tokens: 10, completion_tokens: 4 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }));

    const provider = new OpenAiCompatibleChatProvider({
      name: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
      model: "model-a",
      apiKey: "secret",
      temperature: 0.2,
      timeoutMs: 5_000
    });
    const response = await provider.chat({
      system: "system",
      user: "user",
      maxTokens: 128,
      json: true
    });

    expect(response).toMatchObject({
      text: "translated",
      model: "model-a",
      finishReason: "length",
      usage: { inputTokens: 10, outputTokens: 4 }
    });
    expect(requests[0].url).toBe("https://api.example.com/v1/chat/completions");
    expect((requests[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer secret");
    const body = JSON.parse(String(requests[0].init?.body));
    expect(body).toMatchObject({
      model: "model-a",
      temperature: 0.2,
      max_tokens: 128,
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: "system" }, { role: "user", content: "user" }]
    });
  });

  it("maps Anthropic messages and token usage", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        content: [{ type: "text", text: "你好" }, { type: "tool_use" }],
        stop_reason: "max_tokens",
        usage: { input_tokens: 7, output_tokens: 3 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }));

    const provider = new AnthropicChatProvider({
      baseUrl: "https://api.anthropic.com",
      model: "claude-test",
      apiKey: "key",
      temperature: 0.2,
      timeoutMs: 5_000
    });
    const response = await provider.chat({ system: "sys", user: "usr", maxTokens: 64 });

    expect(response).toMatchObject({
      text: "你好",
      finishReason: "length",
      usage: { inputTokens: 7, outputTokens: 3 }
    });
    expect(requests[0].url).toBe("https://api.anthropic.com/v1/messages");
    const headers = requests[0].init?.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("key");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    const body = JSON.parse(String(requests[0].init?.body));
    expect(body).toMatchObject({ system: "sys", messages: [{ role: "user", content: "usr" }] });
  });

  it("refuses a remote provider unless explicitly allowed", () => {
    const base = {
      provider: "openai-compatible" as const,
      baseUrl: "https://api.example.com",
      model: "model",
      temperature: 0.2,
      timeoutMs: 1_000,
      allowRemote: false
    };
    expect(() => createChatProvider(base)).toThrow(/KNOWLEDGE_AI_ALLOW_REMOTE/u);
    expect(() => createChatProvider({ ...base, allowRemote: true })).not.toThrow();
    expect(() => createChatProvider({
      ...base,
      baseUrl: "http://127.0.0.1:11434",
      provider: "ollama"
    })).not.toThrow();
  });

  it("checks the configured model against the provider model list", async () => {
    const provider = new FakeChatProvider({ model: "missing", models: ["other"] });
    await expect(assertChatModelAvailable(provider)).rejects.toThrow(/not available/u);
    const available = new FakeChatProvider({ model: "present", models: ["present"] });
    await expect(assertChatModelAvailable(available)).resolves.toEqual(["present"]);
  });
});
