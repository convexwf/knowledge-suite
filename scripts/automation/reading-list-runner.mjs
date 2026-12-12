#!/usr/bin/env node
// Import the articles listed in a reading-list data file into Knowledge Suite.
//
// The data file (scripts/automation/reading-lists/agent-risk-finance.json) is
// generated from the human-maintained Markdown list with --write-data and is
// the only input this runner reads; --check-data fails when the document and
// the data file disagree, so prose edits cannot silently change an import.
// Entries that point at a site index (blog home, archive, tag page) are
// skipped by default; collecting a whole blog needs a per-site runner like the
// ones next to this file.
//
// Unlike those runners this one talks to Knowledge Suite directly, because it
// only needs single pages and no list expansion in a browser:
//   relay  – POST /api/capture: the Knowledge Capture Relay extension opens the
//            page in Chrome and sends the rendered DOM. Needs the host in the
//            relay allow-list.
//   fetch  – POST /api/collections/pages with server_fetch: plain HTTP from the server.
//   auto   – relay when the extension is connected and allows the host, else fetch.
// Per-host preferences (for example "capture": "relay", "requiresRelay": true)
// live in the data file's "hosts" object instead of in this script.
//
// Usage: node scripts/automation/reading-list-runner.mjs [options]
//   --check-data         Verify the data file matches the document; import nothing
//   --write-data         Regenerate the data file from the document, then exit
//   --dry-run            Preview every page and report; save nothing
//   --capture <mode>     auto | relay | fetch (default auto)
//   --collection-by <by> site | section (default site)
//   --section <text>     Only sections whose title contains <text>
//   --include-index      Also import site index pages
//   --category <name>    Registered category to save into (default: default)
//   --limit <n>          Stop after n pages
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
    includeIndex: false,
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
    else if (arg === "--include-index") args.includeIndex = true;
    else if (arg === "--capture") args.capture = argv[++index];
    else if (arg === "--collection-by") args.collectionBy = argv[++index];
    else if (arg === "--section") args.section = argv[++index];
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
      ? await api("POST", "/api/capture", { url: entry.url, save: true, overwrite: false, collection, ...category })
      : await api("POST", "/api/collections/pages", {
        inputMode: "server_fetch", url: entry.url, overwrite: false, collection, ...category,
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

async function run(args, data) {
  await mkdir(runtimeDir, { recursive: true });
  const api = createApi(args);
  const all = data.entries ?? [];
  if (all.length === 0) throw new Error(`No entries in ${DATA_PATH}; run --write-data first.`);

  let entries = all.filter((entry) => args.includeIndex || entry.kind === "article");
  if (args.section) entries = entries.filter((entry) => entry.section.includes(args.section));
  if (args.limit) entries = entries.slice(0, args.limit);
  if (entries.length === 0) throw new Error("No entries match the given options.");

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
    skippedIndexPages: args.includeIndex ? 0 : all.filter((entry) => entry.kind === "index").length,
  });

  const orderByCollection = new Map();
  const failures = [];
  const counts = {};
  for (const entry of entries) {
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
        ...(result.attempts.length ? { earlierAttempts: result.attempts } : {}),
      });
    } else {
      failures.push({ url: entry.url, section: entry.section, attempts: result.attempts });
      await writeLog("warn", "article_failed", { url: entry.url, section: entry.section, attempts: result.attempts });
    }
  }

  await writeLog(failures.length ? "warn" : "info", args.dryRun ? "dry_run_complete" : "run_complete", {
    entries: entries.length,
    collections: orderByCollection.size,
    ...counts,
    failures: failures.length,
    failedUrls: failures.map((failure) => failure.url),
  });
  return failures.length ? 1 : 0;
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
