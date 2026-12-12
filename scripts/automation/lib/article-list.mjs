// Turn a site index page into individual article URLs.
//
// Feeds first (RSS/Atom discovered from the page or from a per-host override),
// then sitemap.xml. There is deliberately no "guess the article links from the
// HTML" fallback: a site that cannot be listed is reported so its feed can be
// added to the data file, instead of importing navigation junk.

import { isIndexPage } from "./reading-list.mjs";

const FEED_PATH_CANDIDATES = ["feed.xml", "feed", "rss.xml", "index.xml", "atom.xml", "feed.atom", "rss"];
const SITEMAP_PATH_CANDIDATES = ["sitemap.xml"];

// Pages that show up in sitemaps but are not articles.
const EXCLUDED_PATH_SEGMENTS = new Set([
  "about", "contact", "privacy", "terms", "legal", "login", "signin", "signup", "search",
  "tag", "tags", "category", "categories", "author", "authors", "page", "feed", "rss",
  "sitemap", "robots.txt", "imprint",
]);

export function decodeEntities(value) {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

export function normalizeDate(value) {
  if (!value) return undefined;
  const parsed = Date.parse(decodeEntities(value));
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

export function sameSite(a, b) {
  const host = (value) => new URL(value).hostname.replace(/^www\./, "");
  return host(a) === host(b);
}

export function hostOf(value) {
  return new URL(value).hostname.replace(/^www\./, "");
}

/** Sites that serve their app shell (HTML) for unknown paths still answer /feed.xml with 200. */
export function looksLikeFeed(text) {
  const head = text.slice(0, 4096);
  return /<(rss|feed|rdf:RDF)\b/i.test(head);
}

export function looksLikeSitemap(text) {
  const head = text.slice(0, 4096);
  return /<(urlset|sitemapindex)\b/i.test(head);
}

/** Feed URL declared by the index page via <link rel="alternate">, if any. */
export function discoverFeedUrl(html, baseUrl) {
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/rel=["']?alternate["']?/i.test(tag)) continue;
    if (!/type=["']application\/(rss|atom)\+xml["']/i.test(tag)) continue;
    const href = /href=["']([^"']+)["']/i.exec(tag)?.[1];
    if (!href) continue;
    try {
      return new URL(decodeEntities(href), baseUrl).toString();
    } catch {
      // ignore malformed hrefs and keep looking
    }
  }
  return undefined;
}

function pushItem(items, rawUrl, baseUrl, { published, updated } = {}) {
  if (!rawUrl) return;
  let url;
  try {
    url = new URL(decodeEntities(rawUrl), baseUrl);
  } catch {
    return;
  }
  if (!/^https?:$/.test(url.protocol)) return;
  url.hash = "";
  items.push({
    url: url.toString(),
    publishedAt: normalizeDate(published),
    updatedAt: normalizeDate(updated),
  });
}

/** Article links from an RSS 2.0, RSS 1.0 (RDF) or Atom document. */
export function parseFeed(xml, baseUrl) {
  const items = [];
  if (/<feed\b/i.test(xml) && /<entry\b/i.test(xml)) {
    for (const match of xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi)) {
      const block = match[0];
      const href = /<link\b[^>]*\brel=["']alternate["'][^>]*\bhref=["']([^"']+)["']/i.exec(block)?.[1]
        ?? /<link\b[^>]*\bhref=["']([^"']+)["']/i.exec(block)?.[1];
      pushItem(items, href, baseUrl, {
        published: /<published>([\s\S]*?)<\/published>/i.exec(block)?.[1],
        updated: /<updated>([\s\S]*?)<\/updated>/i.exec(block)?.[1],
      });
    }
    return items;
  }
  for (const match of xml.matchAll(/<item\b[\s\S]*?<\/item>/gi)) {
    const block = match[0];
    const href = /<link>([\s\S]*?)<\/link>/i.exec(block)?.[1]
      ?? /<link\b[^>]*\bhref=["']([^"']+)["']/i.exec(block)?.[1];
    pushItem(items, href, baseUrl, {
      published: /<pubDate>([\s\S]*?)<\/pubDate>/i.exec(block)?.[1]
        ?? /<published>([\s\S]*?)<\/published>/i.exec(block)?.[1]
        ?? /<dc:date>([\s\S]*?)<\/dc:date>/i.exec(block)?.[1],
      updated: /<updated>([\s\S]*?)<\/updated>/i.exec(block)?.[1]
        ?? /<dc:modified>([\s\S]*?)<\/dc:modified>/i.exec(block)?.[1],
    });
  }
  return items;
}

/** URLs from a sitemap; <lastmod> is an update time, not a publish time. */
export function parseSitemap(xml, baseUrl) {
  const items = [];
  for (const match of xml.matchAll(/<url\b[\s\S]*?<\/url>/gi)) {
    const block = match[0];
    pushItem(items, /<loc>([\s\S]*?)<\/loc>/i.exec(block)?.[1], baseUrl, {
      updated: /<lastmod>([\s\S]*?)<\/lastmod>/i.exec(block)?.[1],
    });
  }
  return items;
}

/** Child sitemaps listed by a <sitemapindex>. */
export function parseSitemapIndex(xml, baseUrl) {
  const children = [];
  for (const match of xml.matchAll(/<sitemap\b[\s\S]*?<\/sitemap>/gi)) {
    const loc = /<loc>([\s\S]*?)<\/loc>/i.exec(match[0])?.[1];
    if (!loc) continue;
    try {
      children.push(new URL(decodeEntities(loc), baseUrl).toString());
    } catch {
      // ignore malformed locations
    }
  }
  return children;
}

/**
 * Article links from a listing document, following a <sitemapindex> into its
 * child sitemaps (bounded) so sites that split their sitemap still work.
 */
export async function collectListingItems(listing, { fetchImpl = fetch, maxChildSitemaps = 5 } = {}) {
  const items = parseListing(listing.text, { kind: listing.kind, baseUrl: listing.url });
  if (listing.kind !== "sitemap" || items.length > 0 || !/<sitemapindex\b/i.test(listing.text)) {
    return items;
  }
  const merged = [];
  for (const child of parseSitemapIndex(listing.text, listing.url).slice(0, maxChildSitemaps)) {
    try {
      merged.push(...parseSitemap(await fetchText(child, { fetchImpl }), child));
    } catch {
      // a broken child sitemap should not break the whole site
    }
  }
  return merged;
}

export function isExcludedPath(pathname) {
  const segments = pathname.split("/").filter(Boolean);
  return segments.some((segment) => EXCLUDED_PATH_SEGMENTS.has(segment.toLowerCase()));
}

/**
 * Keep same-site articles, drop pages older than `since`, de-duplicate, sort
 * newest first and cap the list. Undated entries are kept and counted, since
 * feeds and sitemaps differ in what they provide.
 *
 * Sitemaps list the whole site, so `strictPaths` additionally requires entries
 * to sit under the index page's path and skips listing-style pages; feeds list
 * articles directly and are trusted as-is.
 */
export function selectArticles(items, { since, max, site, siteAliases = [], pathPrefix, strictPaths = false }) {
  const seen = new Set();
  const kept = [];
  let droppedByDate = 0;
  let undated = 0;
  const sinceTime = since ? Date.parse(since) : undefined;
  const allowedHosts = new Set([site, ...siteAliases].filter(Boolean).map((value) => value.replace(/^www\./, "")));
  for (const item of items) {
    if (allowedHosts.size > 0 && !allowedHosts.has(hostOf(item.url))) continue;
    const url = new URL(item.url);
    if (isExcludedPath(url.pathname)) continue;
    if (strictPaths) {
      if (pathPrefix) {
        if (!url.pathname.startsWith(pathPrefix) || url.pathname === pathPrefix) continue;
      } else if (url.pathname.split("/").filter(Boolean).length < 2) {
        continue;
      }
      if (isIndexPage(item.url)) continue;
    }
    const key = url.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    // A sitemap only knows lastmod, so fall back to the update time.
    const date = item.publishedAt ?? item.updatedAt;
    if (sinceTime !== undefined && date && Date.parse(date) < sinceTime) {
      droppedByDate += 1;
      continue;
    }
    if (!date) undated += 1;
    kept.push({ ...item, url: key });
  }
  const timeOf = (item) => Date.parse(item.publishedAt ?? item.updatedAt ?? 0) || 0;
  kept.sort((a, b) => timeOf(b) - timeOf(a));
  const selected = Number.isInteger(max) && max > 0 ? kept.slice(0, max) : kept;
  return { selected, droppedByDate, undated, truncated: kept.length - selected.length };
}

/** Path the index page covers, used to scope sitemap entries to that section. */
export function pathPrefixFor(indexUrl) {
  const pathname = new URL(indexUrl).pathname;
  if (pathname === "/" || pathname === "") return undefined;
  return pathname.endsWith("/") ? pathname : `${pathname}/`;
}

/** Fetch helper: plain GET with a timeout and a byte cap, used for feeds and sitemaps. */
export async function fetchText(url, { timeoutMs = 20000, maxBytes = 10 * 1024 * 1024, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, {
    headers: {
      "user-agent": "knowledge-suite-reading-list/1.0",
      accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.8, */*;q=0.5",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status} for ${url}`);
    error.status = response.status;
    throw error;
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > maxBytes) {
    throw new Error(`${url} is larger than ${maxBytes} bytes; refusing to parse`);
  }
  return text;
}

/**
 * Find a listing document for a site: the feed the index page advertises, then
 * common feed paths, then sitemap.xml. `fetchImpl` is injectable for tests.
 */
export async function discoverListing(indexUrl, { feedUrl, fetchImpl = fetch, timeoutMs } = {}) {
  const origin = new URL(indexUrl).origin;
  const attempts = [];
  const tryFetch = async (url, kind) => {
    try {
      const text = await fetchText(url, { fetchImpl, ...(timeoutMs ? { timeoutMs } : {}) });
      const valid = kind === "sitemap" ? looksLikeSitemap(text) : looksLikeFeed(text);
      if (!valid) {
        attempts.push({ url, skipped: `not a ${kind}` });
        return undefined;
      }
      return { url: new URL(url).toString(), kind, text };
    } catch (error) {
      attempts.push({ url, error: String(error?.message ?? error) });
      return undefined;
    }
  };

  if (feedUrl) {
    const found = await tryFetch(feedUrl, "feed");
    if (found) return { ...found, attempts };
  }

  let pageHtml;
  try {
    pageHtml = await fetchText(indexUrl, { fetchImpl, ...(timeoutMs ? { timeoutMs } : {}) });
    const discovered = discoverFeedUrl(pageHtml, indexUrl);
    attempts.push({ url: indexUrl, discovered: discovered ?? null });
    if (discovered) {
      const found = await tryFetch(discovered, "feed");
      if (found) return { ...found, attempts };
    }
    const sitemap = discoverSitemapUrl(pageHtml, indexUrl);
    if (sitemap) {
      const found = await tryFetch(sitemap, "sitemap");
      if (found) return { ...found, attempts };
    }
  } catch (error) {
    attempts.push({ url: indexUrl, error: String(error?.message ?? error) });
  }

  for (const path of FEED_PATH_CANDIDATES) {
    const found = await tryFetch(new URL(path, `${origin}/`).toString(), "feed");
    if (found) return { ...found, attempts };
  }
  for (const path of SITEMAP_PATH_CANDIDATES) {
    const found = await tryFetch(new URL(path, `${origin}/`).toString(), "sitemap");
    if (found) return { ...found, attempts };
  }
  // No feed or sitemap: fall back to the links on the page itself. They are
  // still path-scoped before import, so navigation does not become articles.
  if (pageHtml) return { url: indexUrl, kind: "html", text: pageHtml, attempts };
  return { attempts };
}

/** Sitemap URL declared by the index page via <link rel="sitemap">. */
export function discoverSitemapUrl(html, baseUrl) {
  const match = /<link\b[^>]*\brel=["']?sitemap["']?[^>]*>/i.exec(html);
  const href = match ? /href=["']([^"']+)["']/i.exec(match[0])?.[1] : undefined;
  if (!href) return undefined;
  try {
    return new URL(decodeEntities(href), baseUrl).toString();
  } catch {
    return undefined;
  }
}

/**
 * Last-resort listing: links on the index page itself. Used only when the site
 * has no feed or sitemap, and always combined with the strict path scoping in
 * selectArticles, so navigation links do not become articles.
 */
export function parseHtmlLinks(html, baseUrl) {
  const items = [];
  for (const match of html.matchAll(/<a\b[^>]*\bhref=["']([^"'#]+)["']/gi)) {
    pushItem(items, match[1], baseUrl, {});
  }
  return items;
}

/** Parse a listing document into article links, according to its kind. */
export function parseListing(text, { kind, baseUrl }) {
  if (kind === "html") return parseHtmlLinks(text, baseUrl);
  const isSitemap = kind === "sitemap" || /<urlset\b/i.test(text);
  return isSitemap ? parseSitemap(text, baseUrl) : parseFeed(text, baseUrl);
}
