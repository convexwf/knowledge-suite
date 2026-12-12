#!/usr/bin/env node
// Import the articles listed in a reading-list data file into Knowledge Suite.
//
// The data file (scripts/automation/reading-lists/agent-risk-finance.json) is
// generated from the human-maintained Markdown list with --write-data and is
// the only input this runner reads; --check-data fails when the document and
// the data file disagree, so prose edits cannot silently change an import.
//
// Entries are either single articles or site index pages. An index entry is
// expanded into that site's articles before importing: the feed the page
// advertises (RSS/Atom), then common feed paths, then sitemap.xml, and finally
// the links on the page itself. Everything except feeds is scoped to the index
// page's path so navigation does not become an article. Articles older than the
// site's `since` date are skipped, then the newest `maxPerSite` are kept.
//
// Per-host settings live in the data file's "hosts" object instead of in this
// script:
//   feed: "https://…"     explicit listing for sites without autodiscovery
//   aliases: ["old.com"]  accept links on a domain the site moved to
//   expand: false         import the index page itself (changelogs, docs trees)
//   expand: "skip"        skip the entry (no machine-readable listing at all)
//   since / maxPerSite    per-site overrides of the expand defaults
// A site with no usable listing is reported (site_expand_failed) instead of
// guessed at.
//
// Unlike the per-site runners next to this file this one talks to Knowledge
// Suite directly, because it only needs single pages and no browser:
//   relay  – POST /api/capture: the Knowledge Capture Relay extension opens the
//            page in Chrome and sends the rendered DOM. Needs the host in the
//            relay allow-list.
//   fetch  – POST /api/collections/pages with server_fetch: plain HTTP from the server.
//   auto   – relay when the extension is connected and allows the host, else fetch.
//
// Usage: node scripts/automation/reading-list-runner.mjs [options]
//   --check-data         Verify the data file matches the document; import nothing
//   --write-data         Regenerate the data file from the document, then exit
//   --dry-run            Preview every page and report; save nothing
//   --capture <mode>     auto | relay | fetch (default auto)
//   --collection-by <by> site | section (default site)
//   --section <text>     Only sections whose title contains <text>
//   --site <host>        Only entries on this host
//   --since <date>       Ignore expanded articles older than this date (default from the data file)
//   --max-per-site <n>   Keep at most n expanded articles per site (default from the data file)
//   --no-expand          Skip site index entries instead of expanding them
//   --overwrite          Re-save articles that already exist (backfills meta dates)
//   --category <name>    Registered category to save into (default: default)
//   --limit <n>          Stop after n entries
//   --server <url>       Knowledge Suite base URL (default $KNOWLEDGE_SERVER_URL or http://127.0.0.1:18765)
//   --token <token>      API token (default $KNOWLEDGE_TOKEN or dev-token)
// Exit code: 0 all pages ok, 1 at least one page failed or was rejected.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SKIP_SECTIONS,
  buildReadingListData,
  collectionFor,
  collectionKey,
  compareReadingListData,
  parseReadingList,
  siteOf,
} from "./lib/reading-list.mjs";
import { collectListingItems, discoverListing, parseHtmlLinks, pathPrefixFor, selectArticles, fetchText } from "./lib/article-list.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const suiteRoot = resolve(scriptDir, "../..");
const DATA_PATH = join(scriptDir, "reading-lists", "agent-risk-finance.json");
const runtimeDir = join(suiteRoot, "tmp", "automation", "reading-list");
const logFile = join(runtimeDir, "runner.jsonl");

// Used when --write-data bootstraps the data file.
const DEFAULT_DATA = {
  version: 1,
  source: "agent-risk-finance-reading-list",
  document: "docs/agent-risk-finance-reading-list.zh-CN.md",
  documentUrl: "https://github.com/convexwf/knowledge-suite/blob/master/docs/agent-risk-finance-reading-list.zh-CN.md",
  collectionPrefix: "阅读清单",
  skipSections: DEFAULT_SKIP_SECTIONS,
  expand: { since: "2023-01-01", maxPerSite: 200, feeds: {} },
  hosts: {},
  entries: [],
};

// A page shorter than this after parsing is treated as blocked or empty, not as an article.
const MIN_ARTICLE_CHARS = 800;
const REQUEST_TIMEOUT_MS = 120000;

export function parseArgs(argv) {
  const args = {
    checkData: false,
    writeData: false,
    dryRun: false,
    capture: "auto",
    collectionBy: "site",
    section: undefined,
    site: undefined,
    since: undefined,
    maxPerSite: undefined,
    noExpand: false,
    overwrite: false,
    category: "default",
    limit: undefined,
    server: process.env.KNOWLEDGE_SERVER_URL || "http://127.0.0.1:18765",
    token: process.env.KNOWLEDGE_TOKEN || "dev-token",
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check-data") args.checkData = true;
    else if (arg === "--write-data") args.writeData = true;
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--no-expand") args.noExpand = true;
    else if (arg === "--overwrite") args.overwrite = true;
    else if (arg === "--capture") args.capture = argv[++index];
    else if (arg === "--collection-by") args.collectionBy = argv[++index];
    else if (arg === "--section") args.section = argv[++index];
    else if (arg === "--site") args.site = argv[++index];
    else if (arg === "--since") args.since = argv[++index];
    else if (arg === "--max-per-site") args.maxPerSite = Number(argv[++index]);
    else if (arg === "--category") args.category = argv[++index];
    else if (arg === "--limit") args.limit = Number(argv[++index]);
    else if (arg === "--server") args.server = argv[++index];
    else if (arg === "--token") args.token = argv[++index];
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!["auto", "relay", "fetch"].includes(args.capture)) {
    throw new Error("--capture must be auto, relay or fetch");
  }
  if (!["site", "section"].includes(args.collectionBy)) {
    throw new Error("--collection-by must be site or section");
  }
  if (args.limit !== undefined && !(Number.isInteger(args.limit) && args.limit > 0)) {
    throw new Error("--limit must be a positive integer");
  }
  if (args.maxPerSite !== undefined && !(Number.isInteger(args.maxPerSite) && args.maxPerSite > 0)) {
    throw new Error("--max-per-site must be a positive integer");
  }
  if (args.since !== undefined && Number.isNaN(Date.parse(args.since))) {
    throw new Error("--since must be a date, for example 2023-01-01");
  }
  args.server = String(args.server).replace(/\/+$/, "");
  return args;
}

async function readData() {
  try {
    return JSON.parse(await readFile(DATA_PATH, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`Reading list data file is missing: ${DATA_PATH}\nRun with --write-data to generate it.`);
    }
    throw error;
  }
}

async function readDocument(data) {
  if (!data.document) throw new Error(`Data file ${DATA_PATH} has no "document" field.`);
  const documentPath = resolve(suiteRoot, data.document);
  return { documentPath, markdown: await readFile(documentPath, "utf8") };
}

/** Compare the committed data file with the document it was generated from. */
export async function checkData(data) {
  const { documentPath, markdown } = await readDocument(data);
  const skipSections = data.skipSections;
  const entries = parseReadingList(markdown, { skipSections });
  const report = compareReadingListData(data, entries, { skipSections });
  if (report.ok) {
    return { ok: true, entries: entries.length, documentPath };
  }
  const lines = [`Reading list data is out of date with ${documentPath}:`];
  if (report.missing.length) lines.push(`  ${report.missing.length} link(s) missing from the data file (run --write-data):`);
  for (const url of report.missing.slice(0, 10)) lines.push(`    + ${url}`);
  if (report.extra.length) lines.push(`  ${report.extra.length} link(s) no longer in the document (run --write-data):`);
  for (const url of report.extra.slice(0, 10)) lines.push(`    - ${url}`);
  if (report.changed.length) lines.push(`  ${report.changed.length} entry/entries changed (run --write-data):`);
  for (const url of report.changed.slice(0, 10)) lines.push(`    ~ ${url}`);
  if (report.orderMismatch) lines.push("  Entry order differs from the document (run --write-data).");
  if (report.skipMismatch) lines.push("  The skipSections settings differ from the data file.");
  return { ok: false, message: lines.join("\n") };
}

/** Regenerate the data file from the document, keeping hand-tuned host settings. */
export async function writeData(previous) {
  const documentPath = resolve(suiteRoot, previous.document);
  const markdown = await readFile(documentPath, "utf8");
  const next = buildReadingListData({
    markdown,
    previous,
    document: previous.document,
    documentUrl: previous.documentUrl,
    source: previous.source,
    collectionPrefix: previous.collectionPrefix,
    skipSections: previous.skipSections,
  });
  await mkdir(dirname(DATA_PATH), { recursive: true });
  await writeFile(DATA_PATH, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return { entries: next.entries.length, documentPath };
}

async function writeLog(level, event, fields = {}) {
  const line = JSON.stringify({ at: new Date().toISOString(), level, event, ...fields });
  process.stdout.write(`${line}\n`);
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(logFile, `${line}\n`, { flag: "a" });
}

function createApi(args) {
  return async function api(method, path, body) {
    const url = new URL(path, `${args.server}/`);
    if (args.category !== "default" && !url.searchParams.has("category") && method === "GET") {
      url.searchParams.set("category", args.category);
    }
    const response = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${args.token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { message: text.slice(0, 500) };
    }
    return { status: response.status, ok: response.ok, json };
  };
}

function describeFailure(result) {
  const { json } = result;
  if (json.error === "capture_blocked") {
    return `capture_blocked (${(json.blockReasons ?? []).join(", ") || "unknown"})`;
  }
  return `${result.status} ${json.error ?? ""} ${String(json.message ?? "").slice(0, 300)}`.trim();
}

function pageStats(json) {
  const document = json.document;
  return {
    title: document?.meta?.title ?? json.status?.title,
    chars: document?.meta?.statistics?.charCount ?? String(json.markdown ?? "").length,
    sections: document?.sections?.length ?? 0,
  };
}

/** A relay failure that server_fetch may still recover from. */
function relayCanFallBack(result) {
  if (result.ok) return false;
  if (result.status === 503) return true;
  const message = `${result.json.error ?? ""} ${result.json.message ?? ""}`;
  return /host not allowed|agent_unavailable|capture_blocked|timed out|timeout/i.test(message);
}

/** Capture modes to try for an entry, honouring per-host preferences from the data file. */
export function captureModesFor(entry, { capture, relayConnected, hostConfig }) {
  if (capture !== "auto") return [capture];
  if (hostConfig?.capture === "fetch") return ["fetch"];
  if (hostConfig?.capture === "relay") return relayConnected ? ["relay", "fetch"] : ["fetch"];
  return relayConnected ? ["relay", "fetch"] : ["fetch"];
}

/** Publish/update times known from the feed or sitemap, sent with the save. */
export function metaPayload(entry) {
  const meta = {};
  if (entry.publishedAt) meta.published_at = entry.publishedAt;
  if (entry.updatedAt) meta.updated_at = entry.updatedAt;
  return Object.keys(meta).length > 0 ? { meta } : {};
}

async function processEntry(api, args, entry, collection, hostConfig, relayConnected) {
  const category = args.category === "default" ? {} : { category: args.category };
  const modes = captureModesFor(entry, { capture: args.capture, relayConnected, hostConfig });
  const attempts = [];

  for (const mode of modes) {
    // Preview first: a blocked or near-empty page must not be saved as an article.
    const preview = mode === "relay"
      ? await api("POST", "/api/capture", { url: entry.url, ...category })
      : await api("POST", "/api/ingest/preview", { inputMode: "server_fetch", url: entry.url, ...category });
    if (!preview.ok) {
      attempts.push({ mode, error: describeFailure(preview) });
      if (mode === "relay" && modes.includes("fetch") && relayCanFallBack(preview)) continue;
      break;
    }
    const stats = pageStats(preview.json);
    if (stats.chars < MIN_ARTICLE_CHARS) {
      attempts.push({ mode, error: `only ${stats.chars} characters parsed; treated as blocked or empty` });
      continue;
    }
    if (mode === "fetch" && hostConfig?.requiresRelay) {
      attempts.push({
        mode,
        warning: hostConfig.note ?? "page is rendered in the browser; server fetch is partial, use the relay for the full text",
      });
    }
    const alreadySaved = preview.json.status?.state === "parsed";
    if (args.dryRun) {
      return { ok: true, action: alreadySaved ? "would_attach_existing" : "would_save", mode, ...stats, attempts };
    }

    const saved = mode === "relay"
      ? await api("POST", "/api/capture", { url: entry.url, save: true, overwrite: args.overwrite, collection, ...category, ...metaPayload(entry) })
      : await api("POST", "/api/collections/pages", {
        inputMode: "server_fetch", url: entry.url, overwrite: args.overwrite, collection, ...category, ...metaPayload(entry),
      });
    if (!saved.ok) {
      attempts.push({ mode, error: describeFailure(saved) });
      break;
    }
    if ((!saved.json.saved && !saved.json.reusedExisting) || saved.json.status?.state !== "parsed"
      || !saved.json.collection?.collectionId) {
      attempts.push({ mode, error: "Suite did not confirm a parsed save in the collection" });
      break;
    }
    return {
      ok: true,
      action: saved.json.reusedExisting ? "existing_article_attached" : "article_saved",
      mode,
      collectionId: saved.json.collection.collectionId,
      itemId: saved.json.status.itemId,
      ...(saved.json.reusedExisting ? stats : pageStats(saved.json)),
      attempts,
    };
  }
  return { ok: false, attempts };
}

/** Effective expansion settings for a site: CLI flags, then host overrides, then defaults. */
export function expandConfig(data, entry, args) {
  const host = siteOf(entry.url);
  const globalConfig = data.expand ?? {};
  const hostConfig = data.hosts?.[host] ?? {};
  return {
    host,
    hostConfig,
    // Hosts whose listing is not an article list (changelogs, docs trees) are
    // imported as a single page instead of being expanded.
    disabled: hostConfig.expand === false,
    // Sites with no machine-readable listing at all are skipped with a log line.
    skip: hostConfig.expand === "skip",
    // Domains that serve the same site under another name (e.g. after a move).
    aliases: Array.isArray(hostConfig.aliases) ? hostConfig.aliases : [],
    since: args.since ?? hostConfig.since ?? globalConfig.since,
    max: args.maxPerSite ?? hostConfig.maxPerSite ?? globalConfig.maxPerSite,
    feedUrl: hostConfig.feed ?? globalConfig.feeds?.[host],
  };
}

/** Expand a site index entry into its articles, honouring the site's since/max policy. */
export async function expandSite(entry, data, args, queued) {
  const config = expandConfig(data, entry, args);
  const listing = await discoverListing(entry.url, { feedUrl: config.feedUrl });
  if (!listing.text) {
    return { ok: false, reason: "no feed or sitemap found; add a feed override in the data file", attempts: listing.attempts };
  }
  const items = await collectListingItems(listing);
  // Feeds list articles directly; sitemaps and raw page links also contain
  // navigation, so they are scoped to the index page's path.
  const strictPaths = listing.kind !== "feed";
  let selection = selectArticles(items, {
    since: config.since,
    max: config.max,
    site: config.host,
    siteAliases: config.aliases,
    pathPrefix: strictPaths ? pathPrefixFor(entry.url) : undefined,
    strictPaths,
  });
  let source = listing.url;
  let kind = listing.kind;
  let fallback;
  if (selection.selected.length === 0 && kind !== "html") {
    // The site's sitemap exists but does not cover the listing section (a
    // marketing sitemap, for example); page links are the last resort.
    try {
      const html = await fetchText(entry.url);
      const pageSelection = selectArticles(parseHtmlLinks(html, entry.url), {
        since: config.since,
        max: config.max,
        site: config.host,
        siteAliases: config.aliases,
        pathPrefix: pathPrefixFor(entry.url),
        strictPaths: true,
      });
      if (pageSelection.selected.length > 0) {
        selection = pageSelection;
        source = entry.url;
        kind = "html";
        fallback = "page-links";
      }
    } catch {
      // keep the original (empty) selection
    }
  }
  const selected = selection.selected.filter((item) => !queued.has(item.url));
  return {
    ok: true,
    source,
    kind,
    fallback,
    discovered: items.length,
    droppedByDate: selection.droppedByDate,
    undated: selection.undated,
    truncated: selection.truncated,
    selected,
  };
}

async function run(args, data) {
  await mkdir(runtimeDir, { recursive: true });
  const api = createApi(args);
  const all = data.entries ?? [];
  if (all.length === 0) throw new Error(`No entries in ${DATA_PATH}; run --write-data first.`);

  let entries = all;
  if (args.section) entries = entries.filter((entry) => entry.section.includes(args.section));
  if (args.site) {
    const site = args.site.replace(/^www\./, "");
    entries = entries.filter((entry) => siteOf(entry.url) === site);
  }
  if (args.limit) entries = entries.slice(0, args.limit);
  if (entries.length === 0) throw new Error("No entries match the given options.");
  if (entries.every((entry) => entry.kind === "index") && args.noExpand) {
    throw new Error("All selected entries are site indexes and --no-expand was given.");
  }

  const health = await api("GET", "/api/health");
  if (!health.ok) throw new Error(`Knowledge Suite is not reachable at ${args.server}: ${describeFailure(health)}`);
  const captureStatus = await api("GET", "/api/capture/status");
  const relayConnected = captureStatus.ok && captureStatus.json.agentConnected === true;
  if (args.capture === "relay" && !relayConnected) {
    throw new Error("--capture relay needs the Knowledge Capture Relay extension connected to this server.");
  }

  await writeLog("info", "run_started", {
    server: args.server,
    dryRun: args.dryRun,
    capture: args.capture,
    collectionBy: args.collectionBy,
    relayConnected,
    category: args.category,
    listedLinks: all.length,
    selectedEntries: entries.length,
    indexEntries: entries.filter((entry) => entry.kind === "index").length,
    noExpand: args.noExpand,
    since: args.since ?? data.expand?.since,
    maxPerSite: args.maxPerSite ?? data.expand?.maxPerSite,
  });

  // Explicit article links are queued first so an expanded site does not save
  // them a second time under a different title.
  const queued = new Set(entries.filter((entry) => entry.kind !== "index").map((entry) => entry.url));
  const orderByCollection = new Map();
  const failures = [];
  const siteFailures = [];
  const counts = {};
  let processed = 0;

  const saveEntry = async (entry) => {
    processed += 1;
    const key = collectionKey(entry, args.collectionBy);
    const orderIndex = orderByCollection.get(key) ?? 0;
    orderByCollection.set(key, orderIndex + 1);
    const collection = collectionFor(entry, {
      collectionBy: args.collectionBy,
      prefix: data.collectionPrefix,
      documentUrl: data.documentUrl,
      source: data.source,
      orderIndex,
    });
    const hostConfig = data.hosts?.[siteOf(entry.url)];
    let result;
    try {
      result = await processEntry(api, args, entry, collection, hostConfig, relayConnected);
    } catch (error) {
      result = { ok: false, attempts: [{ mode: "request", error: String(error?.message ?? error).slice(0, 300) }] };
    }
    if (result.ok) {
      counts[result.action] = (counts[result.action] ?? 0) + 1;
      await writeLog("info", result.action, {
        url: entry.url,
        section: entry.section,
        collection: collection.title,
        mode: result.mode,
        title: result.title,
        chars: result.chars,
        collectionId: result.collectionId,
        ...(entry.expandedFrom ? { expandedFrom: entry.expandedFrom } : {}),
        ...(result.attempts.length ? { earlierAttempts: result.attempts } : {}),
      });
    } else {
      failures.push({ url: entry.url, section: entry.section, attempts: result.attempts });
      await writeLog("warn", "article_failed", {
        url: entry.url,
        section: entry.section,
        ...(entry.expandedFrom ? { expandedFrom: entry.expandedFrom } : {}),
        attempts: result.attempts,
      });
    }
  };

  for (const entry of entries) {
    if (entry.kind !== "index") {
      await saveEntry(entry);
      continue;
    }
    if (args.noExpand) {
      await writeLog("info", "site_skipped", { url: entry.url, reason: "--no-expand" });
      continue;
    }
    const config = expandConfig(data, entry, args);
    if (config.skip) {
      await writeLog("info", "site_skipped", { url: entry.url, reason: "hosts.<host>.expand=skip" });
      continue;
    }
    if (config.disabled) {
      // Changelogs and docs trees are the content themselves; import the page.
      await writeLog("info", "site_page_imported", { url: entry.url, reason: "hosts.<host>.expand=false" });
      await saveEntry({ ...entry, kind: "article" });
      continue;
    }
    let expansion;
    try {
      expansion = await expandSite(entry, data, args, queued);
    } catch (error) {
      expansion = { ok: false, reason: String(error?.message ?? error).slice(0, 300) };
    }
    if (!expansion.ok) {
      siteFailures.push({ url: entry.url, reason: expansion.reason, attempts: expansion.attempts });
      await writeLog("warn", "site_expand_failed", {
        url: entry.url,
        reason: expansion.reason,
        ...(expansion.attempts ? { attempts: expansion.attempts } : {}),
      });
      continue;
    }
    await writeLog("info", "site_expanded", {
      url: entry.url,
      source: expansion.source,
      listingKind: expansion.kind,
      ...(expansion.fallback ? { fallback: expansion.fallback } : {}),
      discovered: expansion.discovered,
      droppedByDate: expansion.droppedByDate,
      undated: expansion.undated,
      truncated: expansion.truncated,
      selected: expansion.selected.length,
    });
    for (const item of expansion.selected) {
      queued.add(item.url);
      await saveEntry({
        ...entry,
        url: item.url,
        title: undefined,
        kind: "article",
        publishedAt: item.publishedAt,
        updatedAt: item.updatedAt,
        expandedFrom: entry.url,
      });
    }
  }

  await writeLog((failures.length || siteFailures.length) ? "warn" : "info", args.dryRun ? "dry_run_complete" : "run_complete", {
    entries: processed,
    collections: orderByCollection.size,
    ...counts,
    failures: failures.length,
    failedUrls: failures.map((failure) => failure.url),
    siteFailures: siteFailures.length,
    failedSites: siteFailures.map((failure) => failure.url),
  });
  return (failures.length || siteFailures.length) ? 1 : 0;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\nSee the header of this file for usage.\n`);
    process.exit(1);
  }
  if (args.help) {
    const header = (await readFile(fileURLToPath(import.meta.url), "utf8")).split("\n")
      .filter((line) => line.startsWith("//")).map((line) => line.replace(/^\/\/ ?/, "")).join("\n");
    process.stdout.write(`${header}\n`);
    process.exit(0);
  }
  try {
    let data;
    try {
      data = await readData();
    } catch (error) {
      if (!args.writeData) throw error;
      data = DEFAULT_DATA;
    }
    if (args.writeData) {
      const result = await writeData(data);
      process.stdout.write(`Wrote ${DATA_PATH} (${result.entries} entries from ${result.documentPath}).\n`);
      process.exit(0);
    }
    if (args.checkData) {
      const result = await checkData(data);
      if (result.ok) {
        process.stdout.write(`Reading list data matches ${result.documentPath} (${result.entries} entries).\n`);
        process.exit(0);
      }
      process.stderr.write(`${result.message}\n`);
      process.exit(1);
    }
    process.exitCode = await run(args, data);
  } catch (error) {
    await writeLog("error", "run_failed", { message: String(error?.stack ?? error).slice(0, 2000) });
    process.exitCode = 1;
  }
}
