import { KnowledgeDocument, TranslationBundlePart, TranslationContentBlock } from "./types.js";

declare global {
  interface Window {
    katex?: {
      render: (
        source: string,
        element: HTMLElement,
        options: {
          displayMode?: boolean;
          output?: "html" | "mathml" | "htmlAndMathml";
          strict?: "ignore" | "warn" | "error" | boolean;
          throwOnError?: boolean;
          trust?: boolean;
        }
      ) => void;
    };
  }
}

export interface ReaderRenderContext {
  resolveAsset?: (assetId: string) => Promise<string>;
  resolveAssetUrl?: (sourceUrl: string) => Promise<string>;
  registerObjectUrl?: (url: string) => void;
  onDiagnostic?: (diagnostic: ReaderRenderDiagnostic) => void;
  onSourceSection?: (section: ReaderSection, sectionIndex: number, blocks: HTMLElement[]) => void;
}

export interface ReaderRenderDiagnostic {
  kind: "missing_section_id" | "empty_section";
  sectionIndex: number;
  sectionType: ReaderSection["type"];
}

type ReaderSection = KnowledgeDocument["sections"][number];
type AssetLoadTask = () => Promise<void>;

class LazyAssetQueue {
  private readonly pending: AssetLoadTask[] = [];
  private active = 0;
  private scheduled = 0;
  private disposed = false;
  private readonly maxConcurrent = 3;
  private readonly observer?: IntersectionObserver;
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly context: ReaderRenderContext) {
    if (typeof IntersectionObserver !== "undefined") {
      this.observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          this.observer?.unobserve(entry.target);
          const image = entry.target as HTMLImageElement;
          const task = imageTasks.get(image);
          if (task) this.enqueue(task);
        }
      }, { rootMargin: "900px 0px" });
    }
  }

  observe(image: HTMLImageElement, task: AssetLoadTask): void {
    imageTasks.set(image, task);
    if (this.observer) this.observer.observe(image);
    else {
      this.scheduled += 1;
      globalThis.setTimeout(() => {
        this.scheduled -= 1;
        if (!this.disposed) this.enqueue(task);
        else this.resolveIfIdle();
      }, 0);
    }
  }

  get supportsIntersectionObserver(): boolean {
    return Boolean(this.observer);
  }

  dispose(): void {
    this.disposed = true;
    this.observer?.disconnect();
    this.pending.length = 0;
    this.resolveIfIdle();
  }

  waitForIdle(): Promise<void> {
    if (this.pending.length === 0 && this.active === 0 && this.scheduled === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private enqueue(task: AssetLoadTask): void {
    this.pending.push(task);
    this.pump();
  }

  private pump(): void {
    while (this.active < this.maxConcurrent && this.pending.length > 0) {
      const task = this.pending.shift();
      if (!task) continue;
      this.active += 1;
      void task().finally(() => {
        this.active -= 1;
        if (this.pending.length > 0) this.pump();
        else if (this.active === 0) this.resolveIfIdle();
      });
    }
  }

  private resolveIfIdle(): void {
    if (this.pending.length !== 0 || this.active !== 0 || this.scheduled !== 0) return;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }
}

const imageTasks = new WeakMap<HTMLImageElement, AssetLoadTask>();
const assetQueues = new WeakMap<HTMLElement, LazyAssetQueue>();

export async function renderDocument(
  documentModel: KnowledgeDocument,
  target: HTMLElement,
  context: ReaderRenderContext = {}
): Promise<void> {
  assetQueues.get(target)?.dispose();
  const assetQueue = new LazyAssetQueue(context);
  assetQueues.set(target, assetQueue);
  target.replaceChildren();
  if (!hasLeadingTitleHeading(documentModel)) {
    target.append(headingNode(1, documentModel.meta.title, 0));
  }

  let headingIndex = 1;
  for (const [sectionIndex, section] of documentModel.sections.entries()) {
    const blocks = await renderSection(section, context, assetQueue, () => headingIndex++);
    if (assetQueues.get(target) !== assetQueue) return;
    if (!section.section_id) {
      context.onDiagnostic?.({ kind: "missing_section_id", sectionIndex, sectionType: section.type });
    }
    if (blocks.length === 0) {
      context.onDiagnostic?.({ kind: "empty_section", sectionIndex, sectionType: section.type });
    }
    for (const block of blocks) {
      if (section.section_id) {
        block.dataset.sectionId = section.section_id;
      }
      block.dataset.sectionIndex = String(sectionIndex);
      target.append(block);
    }
    context.onSourceSection?.(section, sectionIndex, blocks);
  }
  if (!assetQueue.supportsIntersectionObserver) await assetQueue.waitForIdle();
}


export interface TranslationRenderOptions {
  displayIndex?: number;
  displayTotal?: number;
  languageLabel?: string;
  collapsed?: boolean;
  onToggle?: (collapsed: boolean) => void;
}

/** Renders a translation part as a read-only block layered after its source anchor. */
export function renderTranslationPart(
  part: TranslationBundlePart,
  targetLang: string,
  options: TranslationRenderOptions = {}
): HTMLElement {
  const section = document.createElement("section");
  section.className = "section-translation";
  section.lang = targetLang;
  section.dataset.translationId = part.partId;
  section.dataset.translationPart = String(part.partIndex);
  section.dataset.anchorSectionId = part.endSectionId;
  const progressAnchor = part.scopeSectionId || part.startSectionId;
  if (progressAnchor) section.dataset.sectionId = progressAnchor;
  if (options.collapsed) section.classList.add("is-collapsed");

  const header = document.createElement("header");
  header.className = "section-translation-header";
  const label = document.createElement("span");
  label.className = "section-translation-label";
  const languageLabel = options.languageLabel || targetLang;
  label.textContent = options.displayTotal && options.displayTotal > 1
    ? `${languageLabel}翻译 · ${options.displayIndex ?? 1}/${options.displayTotal}`
    : `${languageLabel}翻译`;
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "section-translation-toggle";
  toggle.setAttribute("aria-expanded", String(!options.collapsed));
  toggle.textContent = options.collapsed ? "展开" : "收起";

  const body = document.createElement("div");
  body.className = "section-translation-body";
  body.id = `translation-body-${part.partId.replace(/[^A-Za-z0-9_-]/g, "")}`;
  toggle.setAttribute("aria-controls", body.id);
  toggle.addEventListener("click", () => {
    const collapsed = section.classList.toggle("is-collapsed");
    toggle.textContent = collapsed ? "展开" : "收起";
    toggle.setAttribute("aria-expanded", String(!collapsed));
    options.onToggle?.(collapsed);
  });

  header.append(label, toggle);
  section.append(header, body);
  if (part.content) {
    for (const block of part.content.blocks) {
      appendTranslationBlock(body, block);
    }
  }
  return section;
}

function appendTranslationBlock(parent: HTMLElement, block: TranslationContentBlock): void {
  switch (block.k) {
    case "h": {
      const paragraph = document.createElement("p");
      paragraph.className = `translation-heading translation-heading-${Math.min(Math.max(block.lvl ?? 2, 1), 6)}`;
      const strong = document.createElement("strong");
      appendInline(strong, block.t ?? "");
      paragraph.append(strong);
      parent.append(paragraph);
      return;
    }
    case "p":
      parent.append(...paragraphNodes(block.t ?? ""));
      return;
    case "bq": {
      const quote = document.createElement("blockquote");
      quote.append(...paragraphNodes(block.t ?? ""));
      parent.append(quote);
      return;
    }
    case "cap": {
      const caption = document.createElement("p");
      caption.className = "translation-caption";
      appendInline(caption, block.t ?? "");
      parent.append(caption);
      return;
    }
    case "ul": {
      const items = (block.items ?? []).map((item) => typeof item === "string"
        ? item
        : { text: item.t, items: item.items });
      if (items.length > 0) parent.append(buildSectionList(items));
      return;
    }
    case "table": {
      const rows = block.rows ?? [];
      if (rows.length > 0) {
        const scroller = document.createElement("div");
        scroller.className = "translation-table-scroll";
        scroller.append(tableNode(rows));
        parent.append(scroller);
      }
      return;
    }
  }
}

function hasLeadingTitleHeading(documentModel: KnowledgeDocument): boolean {
  const title = normalizeHeadingTitle(documentModel.meta.title);
  if (!title) return false;
  const firstHeading = documentModel.sections.find(
    (section) => section.type === "heading" && section.content?.trim(),
  );
  return Boolean(firstHeading && normalizeHeadingTitle(firstHeading.content ?? "") === title);
}

function normalizeHeadingTitle(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

async function renderSection(
  section: ReaderSection,
  context: ReaderRenderContext,
  assetQueue: LazyAssetQueue,
  nextHeadingIndex: () => number
): Promise<HTMLElement[]> {
  switch (section.type) {
    case "heading":
      return section.content
        ? [headingNode(section.level ?? 2, section.content, nextHeadingIndex(), section.anchor_id)]
        : [];
    case "paragraph":
      return section.content ? paragraphNodes(section.content) : [];
    case "blockquote": {
      if (!section.content) return [];
      const quote = document.createElement("blockquote");
      quote.append(...paragraphNodes(section.content));
      return [quote];
    }
    case "list": {
      const items = section.items ?? [];
      return items.length ? [buildSectionList(items)] : [];
    }
    case "code":
      return [codeBlock(section.content ?? "", section.language)];
    case "figure": {
      const blocks: HTMLElement[] = [];
      for (const asset of section.assets ?? []) {
        const src = asset.path || asset.source_url;
        if (!src) continue;
        blocks.push(imageFigure(src, asset.alt || asset.caption || "", context, assetQueue));
      }
      if (section.content) {
        blocks.push(...paragraphNodes(section.content));
      }
      return blocks;
    }
    case "table": {
      const rows = normalizeSectionRows(section.rows);
      if (rows.length) return [tableNode(rows)];
      return section.content ? paragraphNodes(section.content) : [];
    }
    default:
      return section.content ? paragraphNodes(section.content) : [];
  }
}

function paragraphNodes(text: string): HTMLElement[] {
  const blocks: HTMLElement[] = [];
  const pattern = /(`[^`]*`)|(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\])/g;
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const delimitedMath = match[2];
    if (delimitedMath === undefined) continue;

    appendParagraphText(blocks, text.slice(lastIndex, match.index));
    blocks.push(renderMath(delimitedMath.slice(2, -2), true));
    lastIndex = match.index + match[0].length;
  }

  appendParagraphText(blocks, text.slice(lastIndex));
  if (blocks.length > 0) return blocks;

  const paragraph = document.createElement("p");
  appendInline(paragraph, text);
  return [paragraph];
}

function appendParagraphText(blocks: HTMLElement[], text: string): void {
  if (!text.trim()) return;
  const paragraph = document.createElement("p");
  appendInline(paragraph, text.trim());
  blocks.push(paragraph);
}

function buildSectionList(items: NonNullable<ReaderSection["items"]>): HTMLElement {
  const list = document.createElement("ul");
  for (const item of items) {
    const li = document.createElement("li");
    const text = typeof item === "string" ? item : item.text;
    appendInline(li, text);
    if (typeof item !== "string" && item.items?.length) {
      li.append(buildSectionList(item.items));
    }
    list.append(li);
  }
  return list;
}

function headingNode(level: number, text: string, index: number, anchorId?: string): HTMLElement {
  const normalizedLevel = Math.min(Math.max(level, 1), 6);
  const heading = document.createElement(`h${normalizedLevel}`);
  appendInline(heading, text);
  heading.id = anchorId || slugify(text, index);
  return heading;
}

function codeBlock(code: string, lang?: string): HTMLElement {
  const pre = document.createElement("pre");
  const codeNode = document.createElement("code");
  codeNode.textContent = code;
  if (lang) {
    codeNode.className = `language-${lang}`;
  }
  pre.append(codeNode);
  return pre;
}

function imageFigure(src: string, alt: string, context: ReaderRenderContext, queue: LazyAssetQueue): HTMLElement {
  const figure = document.createElement("figure");
  const image = document.createElement("img");
  image.alt = alt;
  image.loading = "lazy";
  image.decoding = "async";
  image.className = "reader-image-pending";
  const assetId = assetIdFromSrc(src);
  if (assetId && context.resolveAsset) {
    queue.observe(image, async () => {
      try {
        const blobUrl = await context.resolveAsset!(assetId);
        if (!image.isConnected) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        context.registerObjectUrl?.(blobUrl);
        image.src = blobUrl;
        image.classList.remove("reader-image-pending");
      } catch {
        image.alt = alt || `Missing asset ${assetId}`;
        image.classList.remove("reader-image-pending");
      }
    });
  } else if (context.resolveAssetUrl && isProtectedAssetUrl(src)) {
    queue.observe(image, async () => {
      try {
        const blobUrl = await context.resolveAssetUrl!(src);
        if (!image.isConnected) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        context.registerObjectUrl?.(blobUrl);
        image.src = blobUrl;
        image.classList.remove("reader-image-pending");
      } catch {
        image.alt = alt || "Unable to load remote image";
        image.classList.remove("reader-image-pending");
      }
    });
  } else if (isSafeUrl(src, "image")) {
    image.src = src;
    image.classList.remove("reader-image-pending");
  } else {
    image.classList.remove("reader-image-pending");
  }
  figure.append(image);
  if (alt) {
    const caption = document.createElement("figcaption");
    caption.textContent = alt;
    figure.append(caption);
  }
  return figure;
}

function normalizeSectionRows(rows: unknown[] | undefined): string[][] {
  if (!rows) {
    return [];
  }
  return rows
    .filter((row): row is unknown[] => Array.isArray(row))
    .map((row) => row.map((cell) => String(cell ?? "")));
}

function tableNode(rows: string[][]): HTMLElement {
  const table = document.createElement("table");
  const [headerRow, ...bodyRows] = rows;
  const thead = document.createElement("thead");
  const tbody = document.createElement("tbody");
  if (headerRow) {
    thead.append(tableRow(headerRow, "th"));
  }
  for (const row of bodyRows) {
    tbody.append(tableRow(row, "td"));
  }
  table.append(thead, tbody);
  return table;
}

function tableRow(values: string[], cellName: "td" | "th"): HTMLTableRowElement {
  const row = document.createElement("tr");
  for (const value of values) {
    const cell = document.createElement(cellName);
    appendInline(cell, value);
    row.append(cell);
  }
  return row;
}

function appendInline(parent: HTMLElement, text: string): void {
  const pattern = /(`([^`]+)`|\[([^\]]+)]\(([^)]+)\)|\\\((.+?)\\\)|(?<!\$)\$([^$\n]+?)\$(?!\$))/g;
  let lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > lastIndex) {
      appendFormattedText(parent, text.slice(lastIndex, match.index));
    }
    if (match[2] !== undefined) {
      const code = document.createElement("code");
      code.textContent = match[2];
      parent.append(code);
    } else if (match[3] !== undefined && match[4] !== undefined) {
      if (isSafeUrl(match[4], "link")) {
        const link = document.createElement("a");
        link.href = match[4];
        link.rel = "noreferrer";
        appendFormattedText(link, match[3]);
        parent.append(link);
      } else {
        parent.append(document.createTextNode(match[3]));
      }
    } else if (match[5] !== undefined) {
      parent.append(renderMath(match[5], false));
    } else if (match[6] !== undefined) {
      parent.append(renderMath(match[6], false));
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    appendFormattedText(parent, text.slice(lastIndex));
  }
}

function renderMath(source: string, display: boolean): HTMLElement {
  const element = document.createElement(display ? "div" : "span");
  element.className = display ? "math-display" : "math-inline";
  element.dataset.mathSource = source;
  const normalized = source.trim();

  const katex = typeof window === "undefined" ? undefined : window.katex;
  if (katex) {
    try {
      katex.render(normalized, element, {
        displayMode: display,
        output: "htmlAndMathml",
        strict: "ignore",
        throwOnError: false,
        trust: false
      });
      element.classList.add("math-rendered");
      return element;
    } catch {
      element.replaceChildren();
    }
  }

  element.classList.add("math-source");
  element.textContent = normalized;
  return element;
}

function appendFormattedText(parent: HTMLElement, text: string): void {
  if (!text) return;
  const unescaped = unescapeBackslashes(text);
  const segments = parseInlineFormatting(unescaped);
  if (!segments) {
    appendAutolinks(parent, text);
    return;
  }
  for (const segment of segments) {
    if (typeof segment === "string") {
      appendAutolinks(parent, segment);
    } else {
      parent.append(segment.element);
    }
  }
}

type FormatSegment = string | { element: HTMLElement; content: string };

function parseInlineFormatting(text: string): FormatSegment[] | null {
  let changed = false;
  let result: FormatSegment[] = [text];

  const applyPattern = (
    regex: RegExp,
    createElement: () => HTMLElement,
    innerProcess?: (el: HTMLElement, content: string) => void
  ): void => {
    const next: FormatSegment[] = [];
    for (const segment of result) {
      if (typeof segment !== "string") {
        next.push(segment);
        continue;
      }
      const str = segment;
      let lastIndex = 0;
      let matched = false;
      for (const m of str.matchAll(regex)) {
        changed = true;
        matched = true;
        if (m.index! > lastIndex) {
          next.push(str.slice(lastIndex, m.index!));
        }
        const el = createElement();
        const inner = m[1] ?? "";
        if (innerProcess) {
          innerProcess(el, inner);
        } else {
          appendFormattedText(el, inner);
        }
        next.push({ element: el, content: inner });
        lastIndex = m.index! + m[0].length;
      }
      if (matched && lastIndex < str.length) {
        next.push(str.slice(lastIndex));
      } else if (!matched) {
        next.push(segment);
      }
    }
    result = next;
  };

  applyPattern(/\*\*\*(.+?)\*\*\*/g, () => {
    const strong = document.createElement("strong");
    const em = document.createElement("em");
    strong.append(em);
    return strong;
  }, (element, content) => {
    const em = document.createElement("em");
    appendFormattedText(em, content);
    element.replaceChildren(em);
  });

  applyPattern(/___(.+?)___/g, () => {
    const strong = document.createElement("strong");
    const em = document.createElement("em");
    strong.append(em);
    return strong;
  }, (element, content) => {
    const em = document.createElement("em");
    appendFormattedText(em, content);
    element.replaceChildren(em);
  });

  applyPattern(/\*\*(.+?)\*\*/g, () => document.createElement("strong"));
  applyPattern(/__(.+?)__/g, () => document.createElement("strong"));
  applyPattern(/\*(.+?)\*/g, () => document.createElement("em"));
  applyPattern(/_(.+?)_/g, () => document.createElement("em"));
  applyPattern(/~~(.+?)~~/g, () => document.createElement("del"));

  return changed ? result : null;
}

function unescapeBackslashes(text: string): string {
  return text.replace(/\\([\\`*_{}[\]()#+\-.!|~<>])/g, "$1");
}

function appendAutolinks(parent: HTMLElement, text: string): void {
  const pattern = /(https?:\/\/[^\s<>"']+)/g;
  let lastIndex = 0;
  let matched = false;
  for (const match of text.matchAll(pattern)) {
    matched = true;
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const url = match[1];
    const stripped = url.replace(/[.,;:!?)]+$/, "");
    if (isSafeUrl(stripped, "link")) {
      const link = document.createElement("a");
      link.href = stripped;
      link.textContent = stripped;
      link.rel = "noreferrer";
      parent.append(link);
    } else {
      parent.append(document.createTextNode(url));
    }
    lastIndex = match.index + match[0].length;
  }
  if (matched) {
    if (lastIndex < text.length) {
      parent.append(document.createTextNode(text.slice(lastIndex)));
    }
  } else {
    parent.append(document.createTextNode(text));
  }
}

function assetIdFromSrc(src: string): string | undefined {
  const match = src.match(/^assets\/([^/?#]+)$/);
  return match?.[1];
}

function isSafeUrl(value: string, kind: "image" | "link"): boolean {
  if (kind === "link" && value.startsWith("#")) {
    return true;
  }
  try {
    const baseUrl = globalThis.location?.href || "https://reader.invalid/";
    const url = new URL(value, baseUrl);
    if (kind === "image") {
      return url.protocol === "http:" || url.protocol === "https:";
    }
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:";
  } catch {
    return false;
  }
}

function isProtectedAssetUrl(value: string): boolean {
  return /^\/api\/items\/[^/]+\/github-asset\//.test(value);
}

function slugify(text: string, index: number): string {
  const normalized = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
  return normalized ? `${normalized}-${index}` : `section-${index}`;
}
