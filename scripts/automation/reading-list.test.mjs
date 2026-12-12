import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  collectionFor,
  collectionKey,
  compareReadingListData,
  isIndexPage,
  parseReadingList,
  siteOf,
} from "./lib/reading-list.mjs";
import { captureModesFor } from "./reading-list-runner.mjs";

const automationDir = dirname(fileURLToPath(import.meta.url));
const suiteRoot = resolve(automationDir, "../..");
const DOC_PATH = join(suiteRoot, "docs", "agent-risk-finance-reading-list.zh-CN.md");
const DATA_PATH = join(automationDir, "reading-lists", "agent-risk-finance.json");

const sampleMarkdown = [
  "## 文档信息",
  "- [Meta](https://example.com/meta)",
  "## 大模型与 Agent",
  "### 国际",
  "- [OpenAI Research](https://openai.com/research/)：模型研究与进展。",
  "- [Duplicate](https://openai.com/research/)",
  "- [A post](https://example.com/posts/hello)：正文说明。",
  "### 国内",
  "- [Blog index](https://example.com/blog)",
  "## Knowledge 与 adapter 评估",
  "- [Evaluation](https://example.com/eval)",
].join("\n");

describe("parseReadingList", () => {
  it("keeps reading sections, skips meta sections and duplicates", () => {
    const entries = parseReadingList(sampleMarkdown);
    expect(entries.map((entry) => entry.url)).toEqual([
      "https://openai.com/research/",
      "https://example.com/posts/hello",
      "https://example.com/blog",
    ]);
  });

  it("records section, group, note and index kind", () => {
    const [research, post, blog] = parseReadingList(sampleMarkdown);
    expect(research).toEqual({
      section: "大模型与 Agent",
      group: "国际",
      title: "OpenAI Research",
      url: "https://openai.com/research/",
      note: "模型研究与进展。",
      kind: "index",
    });
    expect(post.kind).toBe("article");
    expect(post.note).toBe("正文说明。");
    expect(blog.group).toBe("国内");
    expect(blog.kind).toBe("index");
  });

  it("honours custom skipSections", () => {
    const entries = parseReadingList(sampleMarkdown, { skipSections: ["文档信息", "大模型与 Agent", "Knowledge 与 adapter 评估"] });
    expect(entries).toEqual([]);
  });
});

describe("isIndexPage / siteOf", () => {
  it("treats home and listing pages as indexes", () => {
    expect(isIndexPage("https://example.com/")).toBe(true);
    expect(isIndexPage("https://example.com/blog")).toBe(true);
    expect(isIndexPage("https://blog.janestreet.com/archive/")).toBe(true);
    expect(isIndexPage("https://example.com/posts/hello-world")).toBe(false);
  });

  it("drops the www prefix so both spellings share a site", () => {
    expect(siteOf("https://www.example.com/a")).toBe("example.com");
    expect(siteOf("https://example.com/a")).toBe("example.com");
  });
});

describe("collections", () => {
  const entry = {
    section: "大模型与 Agent",
    group: "国际",
    title: "A post",
    url: "https://www.example.com/posts/hello",
    kind: "article",
  };

  it("groups by site by default and normalises www", () => {
    expect(collectionFor(entry, { prefix: "阅读清单", source: "demo", orderIndex: 2 })).toEqual({
      title: "阅读清单 · example.com",
      rootUrl: "https://example.com/",
      strategy: "create",
      orderIndex: 2,
      depth: 1,
      source: "demo: example.com",
    });
    expect(collectionKey(entry, "site")).toBe("example.com");
  });

  it("can group by document section instead", () => {
    expect(collectionFor(entry, {
      collectionBy: "section",
      prefix: "阅读清单",
      documentUrl: "https://github.com/example/doc.md",
      source: "demo",
      orderIndex: 0,
    })).toEqual({
      title: "阅读清单 · 大模型与 Agent",
      rootUrl: "https://github.com/example/doc.md?section=%E5%A4%A7%E6%A8%A1%E5%9E%8B%E4%B8%8E%20Agent",
      strategy: "create",
      orderIndex: 0,
      depth: 1,
      source: "demo: 国际",
    });
    expect(collectionKey(entry, "section")).toBe("大模型与 Agent");
  });
});

describe("captureModesFor", () => {
  const entry = { url: "https://example.com/a" };

  it("prefers the relay only when it is connected", () => {
    expect(captureModesFor(entry, { capture: "auto", relayConnected: true })).toEqual(["relay", "fetch"]);
    expect(captureModesFor(entry, { capture: "auto", relayConnected: false })).toEqual(["fetch"]);
  });

  it("honours per-host preferences", () => {
    expect(captureModesFor(entry, { capture: "auto", relayConnected: true, hostConfig: { capture: "fetch" } }))
      .toEqual(["fetch"]);
    expect(captureModesFor(entry, { capture: "auto", relayConnected: true, hostConfig: { capture: "relay" } }))
      .toEqual(["relay", "fetch"]);
    expect(captureModesFor(entry, { capture: "auto", relayConnected: false, hostConfig: { capture: "relay" } }))
      .toEqual(["fetch"]);
  });

  it("keeps an explicit --capture mode", () => {
    expect(captureModesFor(entry, { capture: "relay", relayConnected: false })).toEqual(["relay"]);
    expect(captureModesFor(entry, { capture: "fetch", relayConnected: true })).toEqual(["fetch"]);
  });
});

describe("committed data file", () => {
  it("matches the document it was generated from", async () => {
    const data = JSON.parse(await readFile(DATA_PATH, "utf8"));
    const markdown = await readFile(DOC_PATH, "utf8");
    const entries = parseReadingList(markdown, { skipSections: data.skipSections });
    expect(compareReadingListData(data, entries, { skipSections: data.skipSections })).toEqual({
      ok: true,
      missing: [],
      extra: [],
      changed: [],
      orderMismatch: false,
      skipMismatch: false,
    });
    expect(data.entries.length).toBe(entries.length);
  });

  it("keeps the list shape the runner relies on", async () => {
    const data = JSON.parse(await readFile(DATA_PATH, "utf8"));
    expect(data.entries.length).toBeGreaterThan(0);
    expect(new Set(data.entries.map((entry) => entry.section)).size).toBe(4);
    for (const entry of data.entries) {
      expect(entry.url).toMatch(/^https:\/\//);
      expect(entry.title.length).toBeGreaterThan(0);
      expect(["article", "index"]).toContain(entry.kind);
    }
    expect(data.entries.filter((entry) => entry.kind === "article").length).toBeGreaterThan(0);
    expect(data.hosts["bigquant.com"]).toMatchObject({ capture: "relay", requiresRelay: true });
  });

  it("reports drift instead of hiding it", async () => {
    const data = JSON.parse(await readFile(DATA_PATH, "utf8"));
    const markdown = await readFile(DOC_PATH, "utf8");
    const entries = parseReadingList(markdown, { skipSections: data.skipSections });
    const tampered = { ...data, entries: data.entries.slice(1) };
    const report = compareReadingListData(tampered, entries, { skipSections: data.skipSections });
    expect(report.ok).toBe(false);
    expect(report.missing).toEqual([data.entries[0].url]);
  });
});
