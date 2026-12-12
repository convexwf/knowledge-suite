// Pure helpers behind reading-list data files.
//
// The Markdown document stays the human-maintained list, but it is no longer
// read at import time: `reading-list-runner.mjs --write-data` turns it into a
// JSON data file that is committed and reviewed, and `--check-data` (run in
// tests and before pushing) fails whenever the two drift apart.

export const DEFAULT_SKIP_SECTIONS = ["文档信息", "目录", "整理口径", "Knowledge 与 adapter 评估"];

const INDEX_PATH_NAMES = new Set([
  "blog", "posts", "writing", "archive", "research", "insights", "wiki", "doc", "updates",
  "foundation", "coding-agents", "hello-agents", "agents", "jingdongkeji", "zh",
]);

/** True for site entry points (home, archive, tag pages) rather than single articles. */
export function isIndexPage(value) {
  const segments = new URL(value).pathname.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  return INDEX_PATH_NAMES.has(segments[segments.length - 1].toLowerCase());
}

/** Host used to group entries; `www.` is dropped so both spellings share a collection. */
export function siteOf(value) {
  return new URL(value).hostname.replace(/^www\./, "");
}

/**
 * Read list entries from the Markdown document. Only bullet links of the
 * reading sections are used; meta sections and anything that is not a plain
 * `- [title](https://…)` bullet are ignored on purpose.
 */
export function parseReadingList(markdown, { skipSections = DEFAULT_SKIP_SECTIONS } = {}) {
  const skip = new Set(skipSections);
  const entries = [];
  const seen = new Set();
  let section;
  let group;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^(#{2,4})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      if (heading[1].length === 2) {
        section = heading[2];
        group = undefined;
      } else {
        group = heading[2];
      }
      continue;
    }
    if (!section || skip.has(section)) continue;
    const item = /^-\s+\[(.+?)\]\((https:\/\/[^)\s]+)\)\s*[：:]?\s*(.*)$/.exec(line);
    if (!item) continue;
    const url = item[2];
    if (seen.has(url)) continue;
    seen.add(url);
    entries.push({
      section,
      group,
      title: item[1],
      url,
      note: item[3] || undefined,
      kind: isIndexPage(url) ? "index" : "article",
    });
  }
  return entries;
}

/** Drop empty optional fields so parsed and stored entries compare by value. */
export function canonicalEntry(entry) {
  return {
    section: entry.section,
    ...(entry.group ? { group: entry.group } : {}),
    title: entry.title,
    url: entry.url,
    ...(entry.note ? { note: entry.note } : {}),
    kind: entry.kind,
  };
}

/**
 * Compare the entries parsed from the document with the entries stored in the
 * data file. Returns an empty report when they match.
 */
export function compareReadingListData(data, entries, { skipSections = DEFAULT_SKIP_SECTIONS } = {}) {
  const actual = new Map((data.entries ?? []).map((entry) => [entry.url, canonicalEntry(entry)]));
  const expected = new Map(entries.map((entry) => [entry.url, canonicalEntry(entry)]));
  const missing = [...expected.keys()].filter((url) => !actual.has(url));
  const extra = [...actual.keys()].filter((url) => !expected.has(url));
  const changed = [...expected.keys()]
    .filter((url) => actual.has(url))
    .filter((url) => JSON.stringify(expected.get(url)) !== JSON.stringify(actual.get(url)));
  const orderMismatch = missing.length === 0 && extra.length === 0 && changed.length === 0
    && JSON.stringify([...expected.keys()]) !== JSON.stringify([...actual.keys()]);
  const skipMismatch = JSON.stringify(data.skipSections) !== JSON.stringify(skipSections);
  return {
    ok: missing.length === 0 && extra.length === 0 && changed.length === 0 && !orderMismatch && !skipMismatch,
    missing,
    extra,
    changed,
    orderMismatch,
    skipMismatch,
  };
}

export const DEFAULT_EXPAND = { since: "2023-01-01", maxPerSite: 200, feeds: {} };

/** Data file contents built from the document, keeping externally tuned settings. */
export function buildReadingListData({ markdown, previous, document, documentUrl, source, collectionPrefix, skipSections }) {
  const sections = skipSections ?? previous?.skipSections ?? DEFAULT_SKIP_SECTIONS;
  return {
    version: 1,
    source: source ?? previous?.source ?? "reading-list",
    document,
    documentUrl,
    collectionPrefix: collectionPrefix ?? previous?.collectionPrefix ?? "阅读清单",
    skipSections: sections,
    expand: previous?.expand ?? DEFAULT_EXPAND,
    hosts: previous?.hosts ?? {},
    entries: parseReadingList(markdown, { skipSections: sections }),
  };
}

/** The collection an entry belongs to, for the chosen grouping. */
export function collectionFor(entry, { collectionBy = "site", prefix = "阅读清单", documentUrl, source, orderIndex = 0 }) {
  if (collectionBy === "section") {
    return {
      title: `${prefix} · ${entry.section}`,
      // Collections are identified by root URL; the fragment is dropped when
      // URLs are normalised, so the section goes into the query string.
      rootUrl: `${documentUrl}?section=${encodeURIComponent(entry.section)}`,
      strategy: "create",
      orderIndex,
      depth: 1,
      source: entry.group ? `${source}: ${entry.group}` : source,
    };
  }
  const url = new URL(entry.url);
  const site = siteOf(entry.url);
  return {
    title: `${prefix} · ${site}`,
    // Both www and bare spellings map to the same collection, so the root URL
    // is normalised too; otherwise the server would create one collection per
    // spelling with the same title.
    rootUrl: `${url.protocol}//${site}/`,
    strategy: "create",
    orderIndex,
    depth: 1,
    source: `${source}: ${site}`,
  };
}

/** Entries are ordered per collection, so group by whatever the collection is keyed on. */
export function collectionKey(entry, collectionBy = "site") {
  return collectionBy === "section" ? entry.section : siteOf(entry.url);
}
