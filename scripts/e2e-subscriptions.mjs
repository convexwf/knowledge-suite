import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { buildServer } from "../apps/knowledge-ingest-server/dist/server.js";
import { waitForClipperWorker } from "./clipper-test-worker.mjs";

// Independent HTTP writer, temporary category databases and a fresh extension profile.
const root = await mkdtemp(join(tmpdir(), "suite-subscription-e2e-"));
const token = "subscription-test";
const extension = resolve("apps/knowledge-web-clipper/dist");
let app, context, origin;
const reads = [];
const config = { host: "127.0.0.1", port: 0, token, storeRoot: join(root, "store"),
  fetchTimeoutMs: 3000, maxHtmlBytes: 100000, search: "off",
  translation: { enabled: true, model: "external", targetLang: "zh-CN", partChars: 2200,
    maxPartSections: 8, minPartChars: 300, oversizeSplitFactor: 1.8, concurrency: 1, promptVersion: "v1" } };

async function start(port = 0, translationsEnabled = true) {
  app = await buildServer({ ...config, translation: { ...config.translation, enabled: translationsEnabled } });
  app.addHook("onResponse", async (req, res) => {
    if (req.method === "GET" && req.url.includes("/translations?")) {
      reads.push({ status: res.statusCode, etag: req.headers["if-none-match"] });
    }
  });
  origin = await app.listen({ host: "127.0.0.1", port });
}

async function write(path, method, body) {
  const url = new URL(path, origin);
  url.searchParams.set("category", "bot");
  const res = await fetch(url, { method, headers: {
    authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {})
  }, body: body && JSON.stringify(body) });
  const result = await res.json();
  assert.ok(res.ok, JSON.stringify(result));
  return result;
}

async function checkContrast(surface, textSelector) {
  const [foreground, background, border] = await surface.evaluate((element, selector) => {
    const style = getComputedStyle(element);
    const text = selector ? getComputedStyle(element.querySelector(selector)) : style;
    return [text.color, style.backgroundColor, style.borderTopColor];
  }, textSelector);
  function luminance(color) {
    assert.match(color, /^rgb\(/, `expected an opaque color, got ${color}`);
    const [r, g, b] = color.match(/\d+/g).map(Number).map(channel => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const backgroundLuminance = luminance(background);
  const contrast = color => (Math.max(luminance(color), backgroundLuminance) + 0.05) / (Math.min(luminance(color), backgroundLuminance) + 0.05);
  assert.ok(contrast(foreground) >= 4.5, `text contrast: ${contrast(foreground)}`);
  assert.ok(contrast(border) >= 3, `border contrast: ${contrast(border)}`);
  return contrast(foreground).toFixed(1);
}

async function checkAnnotationContrast(mark) {
  const contrast = await mark.evaluate(element => {
    const style = getComputedStyle(element);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--bg-app");
    context.fillRect(0, 0, 1, 1);
    context.fillStyle = getComputedStyle(element.closest(".reader-content")).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    context.globalAlpha = Number(style.opacity);
    context.fillStyle = style.backgroundColor;
    context.fillRect(0, 0, 1, 1);
    const background = context.getImageData(0, 0, 1, 1).data;
    context.fillStyle = style.color;
    context.fillRect(0, 0, 1, 1);
    const foreground = context.getImageData(0, 0, 1, 1).data;
    const luminance = color => {
      const [r, g, b] = Array.from(color).slice(0, 3).map(channel => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const front = luminance(foreground);
    const back = luminance(background);
    return (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05);
  });
  assert.ok(contrast >= 4.5, `annotation text contrast: ${contrast.toFixed(1)}:1`);
  return contrast.toFixed(1);
}

async function checkSelectionToolbar(page, paragraph) {
  const toolbar = page.locator("#annotation-toolbar");
  const editor = page.locator(".annotation-editor");
  const { start, end } = await paragraph.evaluate(el => {
    el.scrollIntoView({ block: "center", behavior: "instant" });
    const text = el.firstChild;
    function point(offset) {
      const range = document.createRange();
      range.setStart(text, offset);
      range.setEnd(text, offset + 1);
      const rect = range.getBoundingClientRect();
      return { x: Math.round(rect.left), y: Math.round(rect.top + rect.height / 2) };
    }
    return { start: point(2), end: point(text.length - 3) };
  });
  assert.ok(end.y > start.y, "selected text wraps across lines");
  async function drag(from, to) {
    // Start a fresh selection even when the previous Cancel restored this same text.
    await page.mouse.click(from.x, from.y);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 12 });
    await page.mouse.up();
    assert.ok(await page.evaluate(() => getSelection().toString().length > 0), "drag selected paragraph text");
    await toolbar.waitFor();
  }
  async function atRelease(popup, point) {
    const box = await popup.boundingBox();
    const { width, height } = page.viewportSize();
    const x = Math.max(8, Math.min(point.x - box.width / 2, width - box.width - 8));
    const y = point.y + 8 + box.height <= height - 8 ? point.y + 8 : Math.max(8, point.y - box.height - 8);
    assert.ok(Math.abs(box.x - x) <= 1 && Math.abs(box.y - y) <= 1, "popup follows the mouse release");
    return box;
  }

  for (const [action, from, to] of [["note", start, end], ["todo", end, start]]) {
    await drag(from, to);
    await atRelease(toolbar, to);
    const quote = await page.evaluate(() => getSelection().toString().trim());
    await toolbar.locator(`[data-action="${action}"]`).click();
    await editor.waitFor();
    assert.equal(await editor.locator(".annotation-editor-quote").textContent(), quote);
    await atRelease(editor, to);
    if (action === "note") await editor.getByRole("button", { name: "Cancel", exact: true }).click();
    else await page.keyboard.press("Escape");
    await toolbar.waitFor();
    await atRelease(toolbar, to);
    assert.equal(await page.evaluate(() => getSelection().toString().trim()), quote);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.action), action);
    await page.keyboard.press("Escape");
    await toolbar.waitFor({ state: "detached" });
  }
  await drag(start, end);
  const contrast = await checkContrast(toolbar, "button");
  await page.mouse.wheel(0, 160);
  await toolbar.waitFor({ state: "detached" });

  const originalViewport = page.viewportSize();
  const width = 720;
  await page.setViewportSize({ ...originalViewport, width });
  const edge = await paragraph.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const firstLine = range.getClientRects()[0];
    // Place the end of a real line of text close to the lower-right corner.
    window.scrollBy({ top: firstLine.top + firstLine.height / 2 - (innerHeight - 32), behavior: "instant" });
    const line = range.getClientRects()[0];
    return { x: Math.floor(line.right - 2), y: Math.round(line.top + line.height / 2) };
  });
  const from = { x: edge.x - 60, y: edge.y };
  await drag(from, edge);
  const box = await atRelease(toolbar, edge);
  assert.ok(box.y + box.height < edge.y, "toolbar flips above the last visible line");
  assert.ok(Math.abs(box.x + box.width - (width - 8)) <= 1, "toolbar stays inside the right edge");
  await toolbar.getByRole("button", { name: "Note" }).click();
  await editor.waitFor();
  await atRelease(editor, edge);
  await page.keyboard.press("Escape");
  await toolbar.waitFor();
  await page.mouse.click(2, originalViewport.height / 2);
  await toolbar.waitFor({ state: "detached" });
  await drag(from, edge);
  await page.setViewportSize(originalViewport);
  await toolbar.waitFor({ state: "detached" });
  console.log(`Passed selection toolbar checks: forward and reverse drags, both editors, Cancel, Escape, scroll, outside click, resize, viewport edges, dark text contrast ${contrast}:1`);
}

try {
  await start();
  const paragraphs = Array.from({ length: 24 }, (_, i) =>
    `Source paragraph ${i + 1}. ` + "A reader can revisit this passage and its original context. ".repeat(6));
  const book = {
    category: "bot", provider: "catbus", platform: "test", itemId: "sub-book", title: "Reading together",
    url: "https://example.org/sub-book", language: "en", markdown: ["# Reading together", ...paragraphs].join("\n\n")
  };
  const imported = await write("/api/import/structured", "POST", book);
  const { doc_id, sections } = imported.document;
  const itemId = imported.knowledgeItem.itemId;
  const [first, second] = paragraphs.slice(0, 2).map(text => sections.find(s => s.content?.includes(text.trim())).section_id);
  const base = `/api/documents/${doc_id}`;
  const annotation = { annotation_id: crypto.randomUUID(), doc_id, section_id: first, type: "todo",
    status: "open", note: "Write a note", text_ref: "Source paragraph 1.",
    created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  await write(base + "/annotations", "POST", annotation);
  const translate = (target_lang, texts) => write(base + "/translations/units", "PUT", {
    target_lang, units: texts.map(([id, markdown]) => ({ section_ids: [id], markdown }))
  });

  context = await chromium.launchPersistentContext(join(root, "chrome"), {
    channel: "chromium", headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  context.setDefaultTimeout(8000);
  const worker = await waitForClipperWorker(context);
  const ext = worker.url().split("/").slice(0, 3).join("/");
  await worker.evaluate(({ origin, token }) => chrome.storage.local.set({ themeMode: "dark", activeServerProfileId: "test",
    serverProfiles: [{ id: "test", name: "Test library", serverUrl: origin, token }] }), { origin, token });
  const reader = await context.newPage();
  const overview = await context.newPage();
  const query = new URLSearchParams({ category: "bot", itemId });
  const readerUrl = `${ext}/reader.html?${query}`;
  const note = (page, selector, text) => page.locator(selector).filter({ hasText: text }).first().waitFor({ state: "attached" });
  const toast = (page, message) => page.locator(".page-toast:visible").filter({ hasText: message });
  await Promise.all([reader.goto(readerUrl), overview.goto(`${ext}/annotations.html?${query}`)]);
  const mark = reader.locator(`mark[data-annotation-id="${annotation.annotation_id}"]`);
  await mark.waitFor();
  for (const theme of ["light", "dark"]) {
    await worker.evaluate(theme => chrome.storage.local.set({ themeMode: theme }), theme);
    await reader.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
    await reader.mouse.move(0, 0);
    await checkAnnotationContrast(mark);
    await mark.hover();
    await checkAnnotationContrast(mark);
    await mark.evaluate(element => element.classList.add("is-done"));
    await checkAnnotationContrast(mark);
    await mark.evaluate(element => element.classList.remove("is-done"));
  }
  await reader.mouse.move(0, 0);
  // Hold an older bootstrap response while the live annotation snapshot advances.
  const captured = Promise.withResolvers();
  const release = Promise.withResolvers();
  await reader.route("**/bootstrap?*", async route => {
    const headers = { ...route.request().headers() };
    delete headers["if-none-match"];
    const snapshot = await route.fetch({ headers });
    captured.resolve();
    await release.promise;
    await route.fulfill({ response: snapshot });
  }, { times: 1 });
  await reader.reload({ waitUntil: "commit" });
  await captured.promise;
  await mark.click();
  const draft = reader.locator(".annotation-editor-input");
  await draft.fill("Keep my draft");
  await overview.bringToFront();
  await overview.getByRole("button", { name: "Todo 1", exact: true }).click();
  const converted = { ...annotation, type: "note", note: "Persisted remote note" };
  await write(base + "/annotations", "POST", converted);
  await note(reader, ".anno-item-body", converted.note);
  const noteContrast = await checkAnnotationContrast(mark);
  console.log(`Passed annotation colors: light and dark Todo, hover, completed Todo, converted Note contrast ${noteContrast}:1`);
  const lateBootstrap = reader.waitForResponse(r => r.url().includes("/bootstrap?"));
  release.resolve();
  await lateBootstrap;
  await overview.getByRole("button", { name: "Todo 0", exact: true }).waitFor();
  assert.equal(await overview.locator(".anno-card").count(), 0);
  const conversionToast = toast(overview, "1 条 Todo 已转为 Note");
  await conversionToast.waitFor();
  assert.equal(await overview.locator("html").getAttribute("data-theme"), "dark");
  const darkContrast = await checkContrast(conversionToast);
  await overview.getByRole("button", { name: "Note 1", exact: true }).click();
  await note(overview, ".anno-card", converted.note);
  assert.equal(await draft.inputValue(), "Keep my draft");
  assert.ok(await reader.locator(".annotation-editor-save").isDisabled());
  assert.equal(await reader.locator(".annotation-item[data-type=todo]").count(), 0);
  assert.equal(await mark.textContent(), annotation.text_ref);
  await reader.locator(".annotation-editor-cancel").click();

  await reader.bringToFront();
  const selectableParagraph = reader.locator("#reader-content p").filter({ hasText: paragraphs[2].trim() }).first();
  await checkSelectionToolbar(reader, selectableParagraph);
  await reader.evaluate(() => window.scrollTo(0, 1000));
  const anchor = reader.locator(`#reader-content [data-section-id="${sections[8].section_id}"]`).first();
  const top = () => anchor.evaluate(el => el.getBoundingClientRect().top);
  const initialTop = await top();
  await translate("zh-CN", [[first, "第一段译文"], [second, "第二段译文"]]);
  await note(reader, ".section-translation-body", "第二段译文");
  assert.ok(Math.abs(await top() - initialTop) <= 2, "reader position after translation insertion");
  await toast(reader, "已更新 2 段译文").waitFor();
  await translate("zh-CN", [[first, "第一段修订"]]);
  await note(reader, ".section-translation-body", "第一段修订");
  await reader.locator(".section-translation-toggle").first().click();
  const count = reads.length;
  await translate("ja", [[first, "日本語テスト"]]);
  await write(base + "/annotations", "POST", { ...converted, note: "Edited note" });
  await note(reader, ".anno-item-body", "Edited note");
  assert.equal(reads.length, count, "another language and annotation edits do not refetch translations");
  await note(overview, ".anno-card", "Edited note");
  assert.equal(await reader.locator(".section-translation-toggle").first().getAttribute("aria-expanded"), "false");

  // A ready frame after resuming the same scope revalidates the ETag without replacing the DOM.
  await reader.locator(".section-translation").first().evaluate(el => { el.dataset.testIdentity = "original"; });
  await Promise.all([
    reader.waitForResponse(r => r.url().includes("/translations?") && r.request().method() === "GET"),
    reader.evaluate(() => { window.dispatchEvent(new Event("pagehide")); window.dispatchEvent(new Event("pageshow")); })
  ]);
  assert.ok(reads.some(read => read.status === 304 && read.etag));
  assert.equal(await reader.locator("[data-test-identity=original]").count(), 1);
  await write(base + "/translations/units?target_lang=zh-CN&section_ids=" + second, "DELETE");
  await reader.getByText("第二段译文").waitFor({ state: "detached" });
  await write(base + "/translations/units?target_lang=zh-CN&section_ids=" + first, "DELETE");
  await reader.locator(".section-translation").waitFor({ state: "detached" });

  const port = Number(new URL(origin).port);
  await context.setOffline(true);
  await app.close();
  await start(port);
  await reader.reload();
  await note(reader, ".anno-item-body", "Edited note");
  assert.equal(await reader.locator(".section-translation").count(), 0);
  await translate("zh-CN", [[first, "断线期间写入"]]);
  await write(base + "/annotations/" + annotation.annotation_id, "DELETE");
  await context.setOffline(false);
  await note(reader, ".section-translation-body", "断线期间写入");
  await mark.waitFor({ state: "detached" });
  await overview.locator(".anno-nav-item").waitFor({ state: "detached" });
  assert.equal(await overview.locator(".anno-card").count(), 0);
  await worker.evaluate(() => chrome.storage.local.set({ translationTargetLang: "ja" }));
  await note(reader, ".section-translation-body", "日本語テスト");
  await write(base + "/translations?target_lang=ja", "DELETE");
  await reader.locator(".section-translation").waitFor({ state: "detached" });
  const nextStream = reader.waitForRequest(r => r.url().includes("/api/events?") && !r.url().includes(doc_id));
  const replacement = await write("/api/import/structured", "POST", { ...book, markdown: book.markdown + "\n\nNew edition." });
  const newDoc = replacement.document.doc_id;
  assert.notEqual(newDoc, doc_id);
  assert.equal(new URL((await nextStream).url()).searchParams.get("docId"), newDoc);
  await note(reader, "#reader-content", "New edition.");
  await context.setOffline(true);
  await app.close();
  await start(port, false);
  await context.setOffline(false);
  const newBase = "/api/documents/" + newDoc;
  const newTodo = { ...annotation, doc_id: newDoc, section_id: replacement.document.sections[1].section_id };
  await write(newBase + "/annotations", "POST", newTodo);
  await note(reader, ".anno-item-body", newTodo.note);
  await overview.locator(".anno-nav-item").filter({ hasText: book.title }).click();
  await write(newBase + "/annotations", "POST", { ...newTodo, type: "note", note: "Translation disabled" });
  await note(reader, ".anno-item-body", "Translation disabled");
  await note(overview, ".anno-card", "Translation disabled");

  // One burst, five independently persisted conversions, then a local save and a remote edit during Undo.
  await reader.bringToFront();
  const batch = paragraphs.slice(3, 8).map((text, i) => ({
    ...newTodo, annotation_id: crypto.randomUUID(), note: `Batch ${i}`, text_ref: `Source paragraph ${i + 4}.`,
    section_id: replacement.document.sections.find(section => section.content?.includes(text.trim())).section_id
  }));
  await Promise.all(batch.map(todo => write(newBase + "/annotations", "POST", todo)));
  await toast(reader, /已更新 [56] 条标注/).waitFor();
  const notes = batch.map(todo => ({ ...todo, type: "note" }));
  await Promise.all(notes.map(note => write(newBase + "/annotations", "POST", note)));
  const batchToast = toast(reader, "5 条 Todo 已转为 Note");
  await batchToast.waitFor();
  await checkContrast(batchToast);
  await batchToast.waitFor({ state: "hidden" });
  const observedSync = () => reader.evaluate(() => window.testSyncMessages);
  await reader.evaluate(() => {
    const el = document.querySelector("#reader-toast");
    window.testSyncMessages = [];
    new MutationObserver(() => {
      if (!el.hidden && el.dataset.source === "sync") window.testSyncMessages.push(el.textContent);
    }).observe(el, { attributes: true, childList: true, subtree: true });
  });
  const localMark = reader.locator(`mark[data-annotation-id="${notes[0].annotation_id}"]`);
  await localMark.click();
  await reader.locator(".annotation-editor-input").fill("My local edit");
  await reader.locator(".annotation-editor-save").click();
  const saved = toast(reader, "Annotation updated.");
  await saved.waitFor();
  await saved.waitFor({ state: "hidden" });
  assert.deepEqual(await observedSync(), [], "local save must not echo as a remote update");

  await localMark.click();
  await reader.locator(".annotation-editor-delete").click();
  const undo = reader.getByRole("button", { name: "Undo", exact: true });
  await undo.waitFor();
  await checkContrast(reader.locator("#reader-toast"));
  await write(newBase + "/annotations", "POST", { ...notes[1], note: "Updated while Undo is available" });
  await note(reader, ".anno-item-body", "Updated while Undo is available");
  await toast(reader, "已更新 1 条标注").waitFor();
  assert.deepEqual(await observedSync(), ["已更新 1 条标注"]);
  console.log(`Passed snackbar checks: five conversions, translated units, local save, Undo priority, dark text contrast ${darkContrast}:1`);

  // An older server can serve snapshots but has no subscription endpoint.
  await reader.route("**/api/events?*", route => route.fulfill({ status: 404, body: "" }));
  await reader.reload();
  await reader.waitForLoadState("networkidle");
  const legacyReads = reads.length;
  await write(newBase + "/annotations", "POST", { ...newTodo, type: "note", note: "Legacy refresh" });
  await reader.bringToFront();
  await reader.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await note(reader, ".anno-item-body", "Legacy refresh");
  assert.equal(reads.length, legacyReads, "skip the unavailable translation endpoint on legacy refresh");
  await write("/api/items/" + encodeURIComponent(itemId) + "?mode=purge", "DELETE");
  await reader.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await note(reader, "#reader-content", "This item was removed");
  console.log("Passed subscription E2E: reader, overview, draft conflict, language, position, cache, ETag, restart, replacement, deletion, disabled translations and legacy fallback");

  const workspace = await write("/api/import/structured", "POST", {
    ...book, itemId: "annotation-workspace", title: "Annotation workspace",
    url: "https://example.org/annotation-workspace"
  });
  const workspaceId = workspace.knowledgeItem.itemId;
  const workspaceDoc = workspace.document.doc_id;
  const source = workspace.document.sections.find(section => section.content?.includes("Source paragraph 20."));
  const stamp = new Date().toISOString();
  const multiline = "First line\nSecond line\n\nAnother paragraph <em>as text</em>";
  const workspaceNote = {
    annotation_id: crypto.randomUUID(), type: "note", doc_id: workspaceDoc, section_id: source.section_id,
    note: multiline, text_ref: "Source paragraph 20.", created_at: stamp, updated_at: stamp
  };
  const notePath = `/api/documents/${workspaceDoc}/annotations`;
  await write(notePath, "POST", workspaceNote);
  const workspaceTodo = { ...workspaceNote, annotation_id: crypto.randomUUID(), type: "todo", status: "open", note: "Follow up later" };
  await write(notePath, "POST", workspaceTodo);
  let contextRequests = 0;
  let releaseContext;
  const slowContext = new Promise(resolve => { releaseContext = resolve; });
  await overview.route("**/api/items/*/annotations/*/context?*", async route => {
    ++contextRequests;
    if (contextRequests === 1) await slowContext;
    await route.continue();
  });
  await overview.goto(`${ext}/annotations.html?${new URLSearchParams({ category: "bot", itemId: workspaceId })}`);
  await overview.bringToFront();
  const card = overview.locator(`[data-annotation-id="${workspaceNote.annotation_id}"]`);
  const body = card.locator(".anno-card-body");
  await body.waitFor();
  assert.equal(await body.innerText(), multiline);
  assert.equal(await body.evaluate(node => getComputedStyle(node).whiteSpace), "pre-wrap");
  assert.equal(await body.locator("em").count(), 0, "note HTML stays literal");
  const docSearch = overview.getByRole("searchbox", { name: "Search documents" });
  await docSearch.fill("No matching title");
  await overview.getByText("No matching documents.", { exact: true }).waitFor();
  await docSearch.fill("workspace");
  assert.equal(await overview.locator(".anno-nav-item").count(), 1);

  const find = overview.getByRole("searchbox", { name: "Search annotations" });
  await find.fill("paragraph 20");
  await card.waitFor();
  await find.fill("No matching note");
  await overview.getByText("No annotations match these filters.", { exact: true }).waitFor();
  await find.fill("");
  await overview.getByRole("button", { name: "Open todos 1", exact: true }).click();
  assert.equal(await card.count(), 0);
  await overview.getByRole("checkbox", { name: "Open" }).check();
  await overview.getByRole("button", { name: "Open todos 0", exact: true }).waitFor();
  await overview.getByRole("button", { name: "All 2", exact: true }).click();

  await card.getByRole("button", { name: "Edit", exact: true }).click();
  const edited = multiline + "\n\nSaved with its paragraph breaks.";
  const editor = card.getByRole("textbox", { name: "Edit annotation text" });
  assert.equal(await editor.inputValue(), multiline);
  await editor.fill(edited);
  const editResponse = overview.waitForResponse(response => response.request().method() === "POST"
    && new URL(response.url()).pathname === `/api/items/${encodeURIComponent(workspaceId)}/annotations`);
  await card.getByRole("button", { name: "Save", exact: true }).click();
  const editResult = await editResponse;
  assert.ok(editResult.ok(), await editResult.text());
  await note(overview, ".anno-card-body", "Saved with its paragraph breaks.");
  assert.equal((await write(notePath, "GET")).annotations.find(a => a.annotation_id === workspaceNote.annotation_id).note, edited);
  await card.getByRole("button", { name: "Copy", exact: true }).click();
  await toast(overview, "Copied").waitFor();
  assert.equal(await overview.getByRole("button", { name: "Delete all annotations", exact: true }).isVisible(), false);
  assert.equal(contextRequests, 0, "loading and editing the list does not prefetch context");
  const showContext = row => row.getByRole("button", { name: "View context", exact: true });
  const panel = card.getByRole("region", { name: "Source context" });
  await showContext(card).click();
  try {
    await panel.getByText("Loading context…").waitFor();
    assert.equal(await card.locator(".anno-card-quote").isVisible(), true, "saved quote remains visible on a slow connection");
  } finally {
    releaseContext();
  }
  await panel.locator("mark").getByText("Source paragraph 20.", { exact: true }).waitFor();
  await panel.getByText(/Source paragraph 19/).waitFor();
  await panel.getByText(/Source paragraph 21/).waitFor();
  assert.equal(contextRequests, 1);
  await panel.locator("mark").click();
  assert.equal(await panel.isVisible(), true, "clicking within the preview keeps it open");
  await card.getByRole("button", { name: "Edit", exact: true }).click();
  await editor.waitFor();
  assert.equal(await panel.isVisible(), false, "an outside action closes the preview");
  await card.getByRole("button", { name: "Cancel", exact: true }).click();

  await context.setOffline(true);
  try {
    await showContext(card).click();
    await panel.locator("mark").waitFor();
    assert.equal(contextRequests, 1, "repeat preview uses its local excerpt offline");
    await overview.keyboard.press("Escape");
    assert.equal(await panel.isVisible(), false);
    assert.equal(await showContext(card).evaluate(node => node === document.activeElement), true);
  } finally {
    await context.setOffline(false);
  }
  await showContext(card).click();
  await panel.getByRole("button", { name: "Open source in Reader", exact: true }).click();
  await reader.waitForURL(url => url.searchParams.get("annotationId") === workspaceNote.annotation_id);
  const focused = reader.locator(`mark[data-annotation-id="${workspaceNote.annotation_id}"].annotation-source-focus`);
  await focused.waitFor();
  assert.ok(await focused.evaluate(node => {
    const box = node.getBoundingClientRect();
    return box.top > 0 && box.bottom < innerHeight;
  }), "linked annotation is in the viewport");
  await reader.waitForFunction(async ({ workspaceId, workspaceDoc }) => {
    const cache = await import(chrome.runtime.getURL("reader-cache.js"));
    const settings = await (await import(chrome.runtime.getURL("settings.js"))).getSettings();
    const snapshot = await cache.peekCachedReaderItem(cache.getReaderItemCacheKey(cache.getReaderCacheScope(settings, "bot"), workspaceId));
    return snapshot?.bootstrap.document?.doc_id === workspaceDoc;
  }, { workspaceId, workspaceDoc });
  const todoCard = overview.locator(`[data-annotation-id="${workspaceTodo.annotation_id}"]`);
  await overview.bringToFront();
  await context.setOffline(true);
  try {
    await showContext(todoCard).click();
    await todoCard.getByRole("region", { name: "Source context" }).locator("mark").waitFor();
    assert.equal(contextRequests, 1, "an unseen anchor uses the existing Reader document offline");
    assert.equal(await overview.getByRole("region", { name: "Source context" }).count(), 1);
  } finally {
    await context.setOffline(false);
  }
  const staleContext = await fetch(`${origin}/api/items/${encodeURIComponent(workspaceId)}`
    + `/annotations/${workspaceNote.annotation_id}/context?category=bot&docId=${doc_id}`,
  { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(staleContext.status, 404, "a previous document version cannot fetch the current context");
  console.log("Passed annotation workspace E2E: multiline text, search, open todos, edit, copy and source navigation.");
  console.log("Passed annotation context E2E: one cold request, offline excerpt and Reader cache, outside click and Escape.");
} finally {
  await context?.close();
  await app?.close();
  await rm(root, { recursive: true, force: true });
}
