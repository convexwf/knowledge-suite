import { describe, expect, it } from "vitest";
import { parseTranslationOutput, sanitizeTranslationContent, stripPromptEcho } from "./parse.js";
import { validateTranslation, TranslationValidationError } from "./validate.js";

describe("parseTranslationOutput", () => {
  it("parses headings, paragraphs, lists, quotes, captions, and tables", () => {
    const result = parseTranslationOutput([
      "## 中文标题",
      "",
      "这是第一段。",
      "",
      "> 引用内容",
      "",
      "- 项目一",
      "  - 子项目",
      "- 项目二",
      "",
      "[图注] 一张图",
      "",
      "| 名称 | 数量 |",
      "| --- | --- |",
      "| 苹果 | 3 |"
    ].join("\n"));

    expect(result.degraded).toBe(false);
    expect(result.content.blocks).toEqual([
      { k: "h", lvl: 2, t: "中文标题" },
      { k: "p", t: "这是第一段。" },
      { k: "bq", t: "引用内容" },
      { k: "ul", items: [{ t: "项目一", items: ["子项目"] }, "项目二"] },
      { k: "cap", t: "一张图" },
      { k: "table", rows: [["名称", "数量"], ["苹果", "3"]] }
    ]);
  });

  it("strips an outer markdown fence, images, and fenced code", () => {
    const result = parseTranslationOutput([
      "```markdown",
      "![图](https://example.com/a.png)",
      "",
      "译文段落。",
      "",
      "```ts",
      "const code = 1;",
      "```",
      "",
      "[图片]",
      "```"
    ].join("\n"));

    expect(result.content.blocks).toEqual([{ k: "p", t: "译文段落。" }]);
  });

  it("degrades ragged tables into paragraphs instead of failing", () => {
    const result = parseTranslationOutput([
      "| A | B |",
      "| --- | --- |",
      "| only one |"
    ].join("\n"));

    expect(result.degraded).toBe(true);
    expect(result.content.blocks).toEqual([
      { k: "p", t: "A B" },
      { k: "p", t: "only one" }
    ]);
  });

  it("rejects output with no usable blocks", () => {
    expect(() => parseTranslationOutput("![图](https://example.com/a.png)\n\n[图片]")).toThrow(/no translatable blocks/u);
  });

  it("strips echoed prompt delimiters, metadata, and horizontal rules", () => {
    const result = parseTranslationOutput([
      "Source language: en",
      "Section path: Philosophy > Philosophy of Cognitive Science",
      "--- SOURCE ---",
      "--- 来源 ---",
      "这是第一段。",
      "--- 结束来源 ---",
      "",
      "<哲学>",
      "这是第二段。",
      "---",
      "</source>"
    ].join("\n"));

    expect(result.content.blocks).toEqual([
      { k: "p", t: "这是第一段。" },
      { k: "p", t: "这是第二段。" }
    ]);
  });

  it("removes an inline echoed marker without merging surrounding text", () => {
    const result = parseTranslationOutput("--- 来源 ---这是段落。--- 结束来源 ---");

    expect(result.content.blocks).toEqual([{ k: "p", t: "这是段落。" }]);
  });

  it("keeps blank lines as separate paragraphs", () => {
    const result = parseTranslationOutput("第一段。\n\n第二段。");

    expect(result.content.blocks).toEqual([
      { k: "p", t: "第一段。" },
      { k: "p", t: "第二段。" }
    ]);
  });

  it("sanitizes prompt echoes in content stored before the parser fix", () => {
    const sanitized = sanitizeTranslationContent({
      v: 1,
      blocks: [
        { k: "p", t: "--- 来源 ---旧译文第一段。" },
        { k: "p", t: "---哲学相关 > 认知科学哲学" },
        { k: "p", t: "旧译文第二段。--- 结束来源 ---" },
        { k: "p", t: "---" },
        { k: "ul", items: ["--- 来源 ---列表项"] }
      ]
    });

    expect(sanitized?.blocks).toEqual([
      { k: "p", t: "旧译文第一段。" },
      { k: "p", t: "旧译文第二段。" },
      { k: "ul", items: ["列表项"] }
    ]);
  });

  it("stripPromptEcho preserves paragraph breaks while dropping markers", () => {
    expect(stripPromptEcho("第一段。\n\n--- 来源 ---\n\n第二段。")).toBe("第一段。\n\n第二段。");
  });
});

describe("validateTranslation", () => {
  const source = "This paragraph explains reranking with `score()` and https://example.com/docs plus $x+y$.";

  function content(text: string) {
    return { v: 1 as const, blocks: [{ k: "p" as const, t: text }] };
  }

  it("accepts a Chinese translation that preserves protected tokens", () => {
    expect(() => validateTranslation({
      sourceText: source,
      content: content("这一段解释重排，使用 `score()` 和 https://example.com/docs 以及 $x+y$。"),
      targetLang: "zh-CN",
      finishReason: "stop"
    })).not.toThrow();
  });

  it("rejects a translation that drops a code span or URL", () => {
    expect(() => validateTranslation({
      sourceText: source,
      content: content("这一段解释重排，但是没有保留占位符。"),
      targetLang: "zh-CN"
    })).toThrow(TranslationValidationError);
  });

  it("rejects truncated output and unchanged text", () => {
    expect(() => validateTranslation({
      sourceText: source,
      content: content("这一段解释重排。"),
      targetLang: "zh-CN",
      finishReason: "length"
    })).toThrow(/truncated/u);

    expect(() => validateTranslation({
      sourceText: "Hello world",
      content: content("Hello world"),
      targetLang: "zh-CN"
    })).toThrow(TranslationValidationError);
  });

  it("rejects text that is too short to be a full translation", () => {
    expect(() => validateTranslation({
      sourceText: "A very long English paragraph. ".repeat(20),
      content: content("短。"),
      targetLang: "zh-CN"
    })).toThrow(/too short/u);
  });
});
