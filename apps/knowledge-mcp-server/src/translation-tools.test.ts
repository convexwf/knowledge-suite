// translation-tools.test.ts — MCP translation tool surface and HTTP mapping
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const { callTranslationTool, isTranslationTool, translationTools } = await vi.importActual<
  typeof import("./translation-tools.js")
>("./translation-tools.js");

function mockResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

function lastRequest(): { url: URL; method: string; body: unknown } {
  const [url, init] = mockFetch.mock.calls.at(-1) as [URL | string, RequestInit | undefined];
  return {
    url: new URL(String(url)),
    method: init?.method ?? "GET",
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
  };
}

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockResolvedValue(mockResponse(200, {}));
});

describe("translation tools", () => {
  it("exposes read, source, save, and delete tools", () => {
    const names = translationTools.map((tool) => tool.name);
    expect(names).toEqual([
      "list_knowledge_translations",
      "get_knowledge_translation",
      "get_knowledge_translation_source",
      "save_knowledge_translation",
      "delete_knowledge_translation",
    ]);
    expect(names.every((name) => isTranslationTool(name))).toBe(true);
    expect(isTranslationTool("get_knowledge_document")).toBe(false);
  });

  it("maps translation reads to the item API", async () => {
    await callTranslationTool("get_knowledge_translation", { itemId: "item/1", targetLang: "zh-TW" });
    const request = lastRequest();
    expect(request.method).toBe("GET");
    expect(request.url.pathname).toBe("/api/items/item%2F1/translations");
    expect(request.url.searchParams.get("target_lang")).toBe("zh-TW");
  });

  it("passes source chunking options", async () => {
    await callTranslationTool("get_knowledge_translation_source", {
      docId: "doc-1",
      targetLang: "ja",
      maxChars: 50_000,
      cursor: 12,
      contextChars: 1200,
      sectionIds: ["s-1", "s-2"],
    });
    const request = lastRequest();
    expect(request.url.pathname).toBe("/api/documents/doc-1/translation-source");
    expect(request.url.searchParams.get("target_lang")).toBe("ja");
    expect(request.url.searchParams.get("max_chars")).toBe("50000");
    expect(request.url.searchParams.get("cursor")).toBe("12");
    expect(request.url.searchParams.get("context_chars")).toBe("1200");
    expect(request.url.searchParams.get("section_ids")).toBe("s-1,s-2");
  });

  it("saves section Markdown as human-authored units", async () => {
    await callTranslationTool("save_knowledge_translation", {
      itemId: "item-1",
      targetLang: "zh-CN",
      model: "codex",
      replace: true,
      sections: [{ sectionIds: ["s-1"], markdown: "## 标题\n\n译文" }],
    });
    const request = lastRequest();
    expect(request.method).toBe("PUT");
    expect(request.url.pathname).toBe("/api/items/item-1/translations/units");
    expect(request.body).toEqual({
      target_lang: "zh-CN",
      units: [{ section_ids: ["s-1"], markdown: "## 标题\n\n译文" }],
      replace: true,
      model: "codex",
    });
  });

  it("deletes selected units or the whole target language", async () => {
    await callTranslationTool("delete_knowledge_translation", {
      docId: "doc-1",
      category: "bot",
      targetLang: "zh-CN",
      sectionIds: ["s-1"],
      partIds: ["tp-1"],
    });
    const request = lastRequest();
    expect(request.method).toBe("DELETE");
    expect(request.url.pathname).toBe("/api/documents/doc-1/translations/units");
    expect(request.url.searchParams.get("category")).toBe("bot");
    expect(request.url.searchParams.get("section_ids")).toBe("s-1");
    expect(request.url.searchParams.get("part_ids")).toBe("tp-1");

    await callTranslationTool("delete_knowledge_translation", { itemId: "item-1" });
    expect(lastRequest().url.searchParams.get("target_lang")).toBe("zh-CN");
  });
});
