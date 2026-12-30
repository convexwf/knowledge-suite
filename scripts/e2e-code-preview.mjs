// Run after building the server and extension. Uses a disposable store and Chromium profile.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { chromium } from "playwright";
import { buildServer } from "../apps/knowledge-ingest-server/dist/server.js";

const temp = await mkdtemp(join(tmpdir(), "suite-preview-"));
const token = "preview-e2e";
const app = await buildServer({ storeRoot: join(temp, "store"), token, host: "127.0.0.1", port: 0,
  fetchTimeoutMs: 5000, maxHtmlBytes: 1000000 });
const extension = resolve("apps/knowledge-web-clipper/dist");
const sha = "a".repeat(40);
const github = `https://github.com/one/client/blob/${sha}/src/main.go#L13-L14`;
const gitlab = `https://gitlab.com/team/demo/service/-/blob/${sha}/src/main.go#L13-14`;
let context;
try {
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const form = new FormData();
  form.append("file", new Blob([`# Preview\n\n[Failure](${github}) and [Fix](${gitlab})\n\n[Normal](https://example.org/)`]), "demo.md");
  const response = await fetch(base + "/api/import/markdown", { method: "POST", body: form, headers: { authorization: "Bearer " + token } });
  const { knowledgeItem } = await response.json();
  assert.ok(knowledgeItem?.itemId, "Markdown import");
  context = await chromium.launchPersistentContext(join(temp, "profile"), {
    executablePath: process.env.CHROME_PATH || undefined, channel: "chromium", headless: true, viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 10000 });
  const id = new URL(worker.url()).host;
  await worker.evaluate(settings => chrome.storage.local.set(settings), { serverProfiles: [{id: "preview", name: "Preview", serverUrl: base, token}], activeServerProfileId: "preview" });
  const page = await context.newPage();
  page.setDefaultTimeout(5500);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  let requests = 0;
  await page.route("**/api/code-references/preview*", async route => {
    requests++;
    const { url, view, before, after } = route.request().postDataJSON();
    assert.equal(route.request().headers().authorization, "Bearer " + token);
    const first = Math.max(1, 13 - before);
    const lines = Array.from({ length: Math.min(60, 14 + after) - first + 1 }, (_, i) =>
      first + i === 13 ? 'const safe = "<script>"' : "// " + (i + first));
    await route.fulfill({ json: { sha, repo: url === github ? "one/client" : "team/demo/service",
      path: "src/main.go", start: 13, end: 14, total: 60, lines, first,
      ...(view === "diff" && { parent: "b".repeat(40), patch: "@@ -13 +13,2 @@\n-old\n+new\n+second" }) } });
  });
  await page.goto(`chrome-extension://${id}/reader.html?itemId=${encodeURIComponent(knowledgeItem.itemId)}`);
  const triggers = page.locator(".cr-trigger");
  await triggers.first().waitFor();
  assert.equal(await triggers.count(), 2);
  assert.equal(requests, 0);
  const link = page.locator("#reader-content a").first();
  assert.equal(await link.getAttribute("href"), github);
  await link.hover();
  await page.locator(".cr-target").first().waitFor();
  assert.equal(await page.locator(".cr-target").count(), 2);
  assert.equal(await page.locator(".cr-body script").count(), 0);
  await page.getByRole("button", { name: "固定", exact: true }).click();
  await triggers.last().click();
  await page.locator(".cr-path").filter({ hasText: "team/demo/service" }).waitFor();
  assert.equal(await page.locator(".cr-panel:visible").count(), 2);
  await page.locator(".cr-panel").last().getByText("提交 Diff").click();
  await page.locator(".cr-add.cr-target").first().waitFor();
  assert.equal(await page.locator(".cr-delete").count(), 1);
  await page.setViewportSize({ width: 720, height: 700 });
  await page.locator(".cr-panel").first().waitFor({ state: "hidden" });
  await page.keyboard.press("Escape");
  await page.locator(".cr-panel").first().waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".cr-panel").count(), 0);
  await triggers.first().focus();
  await page.keyboard.press("Enter");
  await page.locator(".cr-line").first().waitFor();
  assert.equal(requests, 3);
  await page.locator(".cr-controls button").last().click();
  await page.locator(".cr-line").nth(30).waitFor({ state: "attached" });
  await page.keyboard.press("Escape");
  assert.deepEqual(errors, []);
  console.log("PASS Reader links, hover, pin, diff, narrow screen, keyboard, cache, expand");
} finally {
  await context?.close();
  await app.close();
  await rm(temp, { recursive: true, force: true });
}
