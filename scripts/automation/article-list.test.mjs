import { describe, expect, it } from "vitest";
import {
  collectListingItems,
  discoverFeedUrl,
  discoverListing,
  discoverSitemapUrl,
  parseFeed,
  parseListing,
  parseSitemap,
  parseSitemapIndex,
  pathPrefixFor,
  selectArticles,
} from "./lib/article-list.mjs";
import { expandConfig, metaPayload } from "./reading-list-runner.mjs";

const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <item>
    <title>Old post</title>
    <link><![CDATA[https://example.com/posts/old]]></link>
    <pubDate>Mon, 05 Jan 2020 10:00:00 GMT</pubDate>
  </item>
  <item>
    <title>New post</title>
    <link>https://example.com/posts/new</link>
    <pubDate>Wed, 10 Sep 2025 10:00:00 GMT</pubDate>
  </item>
</channel></rss>`;

const atom = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <title>Atom post</title>
    <link rel="alternate" href="https://example.com/atom/post"/>
    <published>2024-03-01T08:00:00Z</published>
    <updated>2024-04-02T09:30:00Z</updated>
  </entry>
</feed>`;

const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.com/posts/2024/alpha</loc><lastmod>2024-06-01</lastmod></url>
  <url><loc>https://example.com/tags/ai</loc><lastmod>2024-06-01</lastmod></url>
  <url><loc>https://example.com/about</loc><lastmod>2024-06-01</lastmod></url>
</urlset>`;

describe("feed discovery", () => {
  it("reads the feed declared by the index page", () => {
    const html = `<html><head>
      <link rel="alternate" type="application/rss+xml" href="/feed.xml">
    </head></html>`;
    expect(discoverFeedUrl(html, "https://example.com/blog/")).toBe("https://example.com/feed.xml");
  });

  it("ignores other alternate links", () => {
    const html = `<link rel="alternate" type="application/json" href="/feed.json">`;
    expect(discoverFeedUrl(html, "https://example.com/")).toBeUndefined();
  });

  it("finds a declared sitemap", () => {
    const html = `<link rel="sitemap" type="application/xml" href="/sitemap.xml">`;
    expect(discoverSitemapUrl(html, "https://example.com/")).toBe("https://example.com/sitemap.xml");
  });
});

describe("feed parsing", () => {
  it("reads RSS items with publish dates", () => {
    expect(parseFeed(rss, "https://example.com/")).toEqual([
      { url: "https://example.com/posts/old", publishedAt: "2020-01-05T10:00:00.000Z", updatedAt: undefined },
      { url: "https://example.com/posts/new", publishedAt: "2025-09-10T10:00:00.000Z", updatedAt: undefined },
    ]);
  });

  it("reads Atom entries with publish and update dates", () => {
    expect(parseFeed(atom, "https://example.com/")).toEqual([
      { url: "https://example.com/atom/post", publishedAt: "2024-03-01T08:00:00.000Z", updatedAt: "2024-04-02T09:30:00.000Z" },
    ]);
  });

  it("reads sitemap lastmod as the update time", () => {
    expect(parseSitemap(sitemap, "https://example.com/")).toEqual([
      { url: "https://example.com/posts/2024/alpha", publishedAt: undefined, updatedAt: "2024-06-01T00:00:00.000Z" },
      { url: "https://example.com/tags/ai", publishedAt: undefined, updatedAt: "2024-06-01T00:00:00.000Z" },
      { url: "https://example.com/about", publishedAt: undefined, updatedAt: "2024-06-01T00:00:00.000Z" },
    ]);
  });

  it("dispatches on the document kind", () => {
    expect(parseListing(sitemap, { kind: "sitemap", baseUrl: "https://example.com/" })).toHaveLength(3);
    expect(parseListing(rss, { kind: "feed", baseUrl: "https://example.com/" })).toHaveLength(2);
  });

  it("follows a sitemap index into its child sitemaps", async () => {
    const index = `<?xml version="1.0"?><sitemapindex><sitemap><loc>https://example.com/sitemap-1.xml</loc></sitemap></sitemapindex>`;
    expect(parseSitemapIndex(index, "https://example.com/sitemap.xml"))
      .toEqual(["https://example.com/sitemap-1.xml"]);
    const items = await collectListingItems(
      { text: index, kind: "sitemap", url: "https://example.com/sitemap.xml" },
      { fetchImpl: async (url) => ({ ok: true, text: async () => (url === "https://example.com/sitemap-1.xml" ? sitemap : "") }) }
    );
    expect(items.map((item) => item.url)).toEqual([
      "https://example.com/posts/2024/alpha",
      "https://example.com/tags/ai",
      "https://example.com/about",
    ]);
  });
});

describe("selectArticles", () => {
  const items = parseFeed(rss, "https://example.com/");

  it("drops articles older than the since date and keeps the newest", () => {
    const result = selectArticles(items, { since: "2023-01-01", max: 10, site: "example.com" });
    expect(result.selected.map((item) => item.url)).toEqual(["https://example.com/posts/new"]);
    expect(result.droppedByDate).toBe(1);
    expect(result.undated).toBe(0);
  });

  it("keeps undated articles and counts them", () => {
    const result = selectArticles([
      { url: "https://example.com/posts/a" },
      { url: "https://example.com/posts/b", publishedAt: "2024-01-01T00:00:00.000Z" },
    ], { since: "2023-01-01", max: 10, site: "example.com" });
    expect(result.selected).toHaveLength(2);
    expect(result.undated).toBe(1);
  });

  it("caps the list and reports how many were truncated", () => {
    const many = Array.from({ length: 5 }, (_, index) => ({
      url: `https://example.com/posts/${index}`,
      publishedAt: `202${index}-01-01T00:00:00.000Z`,
    }));
    const result = selectArticles(many, { max: 2, site: "example.com" });
    expect(result.selected.map((item) => item.url)).toEqual([
      "https://example.com/posts/4",
      "https://example.com/posts/3",
    ]);
    expect(result.truncated).toBe(3);
  });

  it("excludes non-article paths, other sites and duplicates", () => {
    const result = selectArticles([
      { url: "https://example.com/tags/ai" },
      { url: "https://example.com/about" },
      { url: "https://other.com/posts/x" },
      { url: "https://example.com/posts/a" },
      { url: "https://example.com/posts/a" },
    ], { max: 10, site: "example.com" });
    expect(result.selected.map((item) => item.url)).toEqual(["https://example.com/posts/a"]);
  });

  it("keeps depth-1 articles from feeds", () => {
    const result = selectArticles([
      { url: "https://example.com/idempotency-keys", publishedAt: "2024-01-01T00:00:00.000Z" },
    ], { max: 10, site: "example.com" });
    expect(result.selected).toHaveLength(1);
  });

  it("accepts alias hosts for sites that moved domains", () => {
    const result = selectArticles([
      { url: "https://baoyu.io/blog/a", publishedAt: "2024-01-01T00:00:00.000Z" },
      { url: "https://elsewhere.com/blog/b", publishedAt: "2024-01-01T00:00:00.000Z" },
    ], { max: 10, site: "baoyu.ai", siteAliases: ["baoyu.io"] });
    expect(result.selected.map((item) => item.url)).toEqual(["https://baoyu.io/blog/a"]);
  });

  it("scopes sitemap entries to the index page path and skips listing pages", () => {
    const items = [
      { url: "https://example.com/blog/a", updatedAt: "2024-01-01T00:00:00.000Z" },
      { url: "https://example.com/blog/", updatedAt: "2024-01-01T00:00:00.000Z" },
      { url: "https://example.com/", updatedAt: "2024-01-01T00:00:00.000Z" },
      { url: "https://example.com/pricing", updatedAt: "2024-01-01T00:00:00.000Z" },
      { url: "https://example.com/blog/tags/ai", updatedAt: "2024-01-01T00:00:00.000Z" },
    ];
    const result = selectArticles(items, {
      max: 10,
      site: "example.com",
      pathPrefix: "/blog/",
      strictPaths: true,
    });
    expect(result.selected.map((item) => item.url)).toEqual(["https://example.com/blog/a"]);
  });

  it("derives the path prefix from the index page", () => {
    expect(pathPrefixFor("https://example.com/blog")).toBe("/blog/");
    expect(pathPrefixFor("https://example.com/research/")).toBe("/research/");
    expect(pathPrefixFor("https://example.com/")).toBeUndefined();
  });
});

describe("discoverListing", () => {
  const html = `<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head></html>`;
  const responses = {
    "https://example.com/blog/": html,
    "https://example.com/feed.xml": rss,
  };
  const fetchImpl = async (url) => {
    const body = responses[String(url)];
    if (body === undefined) return { ok: false, status: 404, text: async () => "" };
    return { ok: true, status: 200, text: async () => body };
  };

  it("prefers the feed advertised by the index page", async () => {
    const listing = await discoverListing("https://example.com/blog/", { fetchImpl });
    expect(listing.url).toBe("https://example.com/feed.xml");
    expect(listing.kind).toBe("feed");
    expect(parseListing(listing.text, { kind: listing.kind, baseUrl: listing.url })).toHaveLength(2);
  });

  it("uses an explicit per-host feed override first", async () => {
    const listing = await discoverListing("https://example.com/blog/", {
      fetchImpl,
      feedUrl: "https://example.com/feed.xml",
    });
    expect(listing.url).toBe("https://example.com/feed.xml");
  });

  it("skips candidates that answer with an HTML app shell", async () => {
    const appShell = "<!doctype html><html><body>app</body></html>";
    const listing = await discoverListing("https://example.com/blog/", {
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/blog/" || path === "/sitemap.xml") {
          return { ok: true, status: 200, text: async () => (path === "/sitemap.xml" ? sitemap : appShell) };
        }
        return { ok: true, status: 200, text: async () => appShell };
      },
    });
    expect(listing.kind).toBe("sitemap");
    expect(listing.url).toBe("https://example.com/sitemap.xml");
  });

  it("falls back to the page's own links when nothing else exists", async () => {
    const page = `<a href="/blog/alpha">Alpha</a>`;
    const listing = await discoverListing("https://example.com/blog/", {
      fetchImpl: async (url) => {
        if (new URL(url).pathname === "/blog/") return { ok: true, status: 200, text: async () => page };
        return { ok: false, status: 404, text: async () => "" };
      },
    });
    expect(listing.kind).toBe("html");
    expect(selectArticles(parseListing(listing.text, { kind: "html", baseUrl: listing.url }), {
      max: 10,
      site: "example.com",
      pathPrefix: "/blog/",
      strictPaths: true,
    }).selected.map((item) => item.url)).toEqual(["https://example.com/blog/alpha"]);
  });

  it("reports when no listing can be found", async () => {
    const listing = await discoverListing("https://empty.example/", {
      fetchImpl: async () => ({ ok: false, status: 404, text: async () => "" }),
    });
    expect(listing.text).toBeUndefined();
    expect(listing.attempts.length).toBeGreaterThan(0);
  });
});

describe("expand settings and meta payload", () => {
  const data = {
    expand: { since: "2023-01-01", maxPerSite: 200, feeds: { "example.com": "https://example.com/feed.xml" } },
    hosts: { "example.com": { since: "2024-01-01", maxPerSite: 5 } },
  };
  const entry = { url: "https://www.example.com/blog/" };

  it("lets host overrides win over global defaults and CLI flags win over both", () => {
    expect(expandConfig(data, entry, {})).toMatchObject({
      host: "example.com",
      since: "2024-01-01",
      max: 5,
      feedUrl: "https://example.com/feed.xml",
    });
    expect(expandConfig(data, entry, { since: "2025-01-01", maxPerSite: 1 })).toMatchObject({
      since: "2025-01-01",
      max: 1,
    });
  });

  it("sends known dates as document meta and omits unknown ones", () => {
    expect(metaPayload({})).toEqual({});
    expect(metaPayload({ publishedAt: "2024-01-01T00:00:00.000Z" }))
      .toEqual({ meta: { published_at: "2024-01-01T00:00:00.000Z" } });
    expect(metaPayload({
      publishedAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-02-01T00:00:00.000Z",
    })).toEqual({
      meta: { published_at: "2024-01-01T00:00:00.000Z", updated_at: "2024-02-01T00:00:00.000Z" },
    });
  });
});
