import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "playwright";

// Run after building the extension. All HTTP and Chrome APIs are isolated from user data.
const origin = "http://127.0.0.1:18765";
const extension = resolve("apps/knowledge-web-clipper/dist");
const updatedAt = "2026-12-22T12:00:00Z";
const collection = {
  collectionId: "test-collection",
  title: "Collection regression",
  sourceType: "manual_section",
  state: "active",
  createdAt: updatedAt,
  updatedAt
};
let items = Array.from({ length: 34 }, (_, orderIndex) => ({
  collectionItemId: `member-${orderIndex}`,
  itemId: `item-${orderIndex}`,
  normalizedUrl: `https://example.com/${orderIndex}`,
  title: `Article ${orderIndex}`,
  docId: orderIndex === 1 ? undefined : `document-${orderIndex}`,
  sourceType: orderIndex === 0 ? "epub" : orderIndex === 1 ? "url" : undefined,
  itemState: orderIndex === 0 ? "parsed" : orderIndex === 1 ? "captured" : undefined,
  state: "saved",
  orderIndex,
  updatedAt
}));
const details = new Map();
const browser = await chromium.launch({ headless: true });
let collectionRequests = 0;
let releaseSlowDetail;
const slowDetail = new Promise(resolve => { releaseSlowDetail = resolve; });

try {
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.openedPages = [];
    window.chrome = {
      storage: {
        local: { get: async () => ({ requestTimeoutMs: 3000 }), set: async () => {} },
        onChanged: { addListener: () => {} }
      },
      runtime: { getURL: path => path },
      tabs: {
        query: async () => [],
        create: async ({ url }) => { window.openedPages.push(url); }
      }
    };
  });
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    const path = decodeURIComponent(url.pathname);
    const summary = { ...collection, itemCount: items.length };
    if (url.origin !== origin) return route.abort();
    if (path === "/api/reader-list/bootstrap") {
      return route.fulfill({ json: {
        entries: [{ kind: "collection", collection: summary }],
        categories: ["default"], defaultCategory: "default", tags: [], page: 1, pageSize: 20, total: 1
      } });
    }
    if (path === "/api/collections/test-collection") {
      ++collectionRequests;
      if (collectionRequests === 1) return route.fulfill({ status: 503, json: { message: "Try again" } });
      return route.fulfill({ json: { collection: summary, items } });
    }
    if (path.startsWith("/api/items/")) {
      const itemId = path.split("/").at(-1);
      const item = items.find(item => item.itemId === itemId);
      if (route.request().method() === "DELETE") {
        assert.equal(url.searchParams.get("mode"), "purge");
        items = items.filter(item => item.itemId !== itemId);
        return route.fulfill({ json: { itemId, deleted: true } });
      }
      const count = (details.get(itemId) ?? 0) + 1;
      details.set(itemId, count);
      if (itemId === "item-0" && count === 1) {
        await slowDetail;
        return route.abort().catch(() => {});
      }
      return route.fulfill({ json: { item: {
        ...item, sourceType: item.sourceType ?? "url", state: item.itemState ?? "parsed",
        activeDocId: item.docId, activeRawdocId: "raw-id", identityHash: "test-hash",
        creators: [], tags: ["test-tag"], createdAt: updatedAt
      } } });
    }
    if (path.startsWith("/api/") || path.includes("..")) return route.fulfill({ status: 404 });
    await route.fulfill({ path: resolve(extension, path.slice(1)) });
  });
  await page.goto(`${origin}/items.html`);
  const parent = page.locator(".collection-row");
  const rows = parent.locator(".nested-item-row");
  await parent.getByRole("button", { name: "Items", exact: true }).click();
  const retryCollection = parent.getByRole("button", { name: "Retry", exact: true });
  await retryCollection.waitFor();
  await parent.locator("input[data-collection-id]").check();
  await retryCollection.click();
  await rows.nth(33).waitFor();
  assert.equal(await rows.count(), 34);
  assert.equal(collectionRequests, 2);
  assert.equal(details.size, 0);
  assert.equal(await rows.locator("input:checked").count(), 34);
  assert.equal(await rows.nth(1).getByRole("button", { name: "Read", exact: true }).isDisabled(), true);

  const first = rows.first();
  await first.getByRole("button", { name: "Item details" }).click();
  await first.getByText("Loading item details...").waitFor();
  assert.equal(await rows.count(), 34);
  const last = rows.last();
  await last.getByRole("button", { name: "Read", exact: true }).click();
  await last.getByRole("button", { name: "Annotations", exact: true }).click();
  await page.waitForFunction(() => window.openedPages.length === 2);
  assert.deepEqual(await page.evaluate(() => window.openedPages), [
    "reader.html?itemId=item-33", "annotations.html?itemId=item-33&category=default"
  ]);

  await first.getByRole("button", { name: "Retry", exact: true }).click();
  await first.getByText("test-tag", { exact: true }).waitFor();
  await first.locator("summary").click();
  await first.getByRole("button", { name: "Purge", exact: true }).waitFor();
  assert.equal(await first.getByRole("button", { name: "Reparse", exact: true }).isEnabled(), true);
  assert.deepEqual([...details], [["item-0", 2]]);
  page.once("dialog", dialog => void dialog.accept());
  await first.getByRole("button", { name: "Purge", exact: true }).click();
  await parent.getByText("33 pages", { exact: true }).waitFor();
  await parent.getByRole("button", { name: "Items", exact: true }).click();
  await rows.nth(32).waitFor();
  assert.equal(await rows.count(), 33);
  assert.equal(collectionRequests, 3);
  assert.deepEqual([...details], [["item-0", 2]]);
  console.log("Collection items E2E passed: request count, retries, selection, navigation and purge refresh.");
} finally {
  releaseSlowDetail();
  await browser.close();
}
