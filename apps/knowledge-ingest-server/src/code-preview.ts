import { z } from "zod";

const providers = z.array(z.object({
  kind: z.enum(["github", "gitlab"]),
  host: z.string().regex(/^[\w.-]+(:\d+)?$/),
  api: z.string().url(),
  authenticated: z.boolean().default(false),
  repos: z.array(z.string()).optional()
}).strict());

const defaults = [
  { kind: "github", host: "github.com", api: "https://api.github.com" },
  { kind: "gitlab", host: "gitlab.com", api: "https://gitlab.com/api/v4" }
];

const input = z.object({
  url: z.string().max(2048),
  view: z.enum(["source", "diff"]).default("source"),
  before: z.number().int().min(0).max(199).default(8),
  after: z.number().int().min(0).max(199).default(8)
}).strict();

export class PreviewError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const invalid = () => new PreviewError(400, "源码链接或行号无效");
const missing = () => new PreviewError(404, "无法预览该仓库、版本或文件");
const tooLarge = () => new PreviewError(413, "内容过大，请打开原链接");
const unavailable = () => new PreviewError(422, "无法取得完整补丁，请打开原链接");

function parseReference(raw: string, hosts: z.infer<typeof providers>) {
  if (/[\\\s\x00-\x1f]/.test(raw) || /%2f|%5c|%25|%2e/i.test(raw) || /\/\.{1,2}\//.test(raw)) throw invalid();
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid(); }
  if (url.protocol !== "https:" || url.username || url.password || url.search) throw invalid();
  const host = hosts.find(h => h.host === url.host);
  if (!host) throw missing();
  const range = /^#L([1-9]\d{0,6})(?:-L?([1-9]\d{0,6}))?$/.exec(url.hash);
  const match = host.kind === "github"
    ? /^\/([^/]+\/[^/]+)\/blob\/([a-f0-9]{8,40})\/(.+)$/i.exec(url.pathname)
    : /^\/([^/]+(?:\/[^/]+)+)\/-\/blob\/([a-f0-9]{8,40})\/(.+)$/i.exec(url.pathname);
  if (!range || !match) throw invalid();
  let repo: string, path: string;
  try {
    repo = decodeURIComponent(match[1]);
    path = decodeURIComponent(match[3]);
  } catch { throw invalid(); }
  if ([repo, path].some(value => /[\x00-\x1f\x7f]/.test(value) ||
      value.split("/").some(part => !part || part === "." || part === ".."))) throw invalid();
  if (host.repos && !host.repos.includes(repo)) throw missing();
  const start = Number(range[1]), end = Number(range[2] ?? range[1]);
  if (start > end || end - start >= 200) throw invalid();
  return { host, repo, path, ref: match[2].toLowerCase(), start, end };
}

// Limit decoded bytes as well as the wire size (compressed responses may expand).
async function boundedJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if ([403, 429].includes(response.status)) throw new PreviewError(429, "访问受限或请求过多");
    throw missing();
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw tooLarge();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const githubCommit = z.object({
  sha, parents: z.array(z.object({ sha })),
  files: z.array(z.object({ filename: z.string(), patch: z.string().optional() })).optional()
});
const gitlabCommit = z.object({ id: sha, parent_ids: z.array(sha) });
const gitlabDiff = z.array(z.object({
  new_path: z.string(), diff: z.string(), collapsed: z.boolean().optional(), too_large: z.boolean().optional()
}));
const file = z.object({ encoding: z.literal("base64"), size: z.number(), content: z.string() });

// Reject cut-off hunks instead of displaying a partial change as a complete patch.
function completePatch(patch: string): boolean {
  if (patch.length > 128000 || !patch.startsWith("@@ ")) return false;
  let old = 0, added = 0;
  const rows = patch.replace(/\n$/, "").split("\n");
  if (rows.length > 3000) return false;
  for (const row of rows) {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(row);
    if (header) {
      if (old || added) return false;
      old = Number(header[1] ?? 1);
      added = Number(header[2] ?? 1);
    } else if (row.startsWith("\\")) continue;
    else if (row.startsWith("+")) added--;
    else if (row.startsWith("-")) old--;
    else if (row.startsWith(" ")) { old--; added--; }
    else return false;
  }
  return old === 0 && added === 0;
}

export function createCodePreview(suiteToken: string, env: NodeJS.ProcessEnv = process.env, transport = fetch) {
  const hosts = providers.parse(env.KNOWLEDGE_CODE_HOSTS ? JSON.parse(env.KNOWLEDGE_CODE_HOSTS) : defaults);
  const used = new Set<string>();
  const tokens = new Map<string, string>();
  for (const host of hosts) {
    const api = new URL(host.api);
    if (api.protocol !== "https:" || api.username || api.password || api.search || api.hash || used.has(host.host)) {
      throw new Error("Invalid code preview host");
    }
    used.add(host.host);
    if (!host.authenticated) continue;
    const token = env[`KNOWLEDGE_CODE_${host.kind.toUpperCase()}_TOKEN`];
    if (!host.repos?.length || !suiteToken || suiteToken === "dev-token" || !token || tokens.has(host.kind)) {
      throw new Error("Authenticated code preview requires a unique provider, private Suite token, repository list and read token");
    }
    tokens.set(host.kind, token);
  }

  return async (body: unknown) => {
    const parsed = input.safeParse(body);
    if (!parsed.success) throw invalid();
    const { url, before, after, view } = parsed.data;
    const { host, repo, ref, path, start, end } = parseReference(url, hosts);
    const github = host.kind === "github";
    const enc = encodeURIComponent;
    const segments = (value: string) => value.split("/").map(enc).join("/");
    const base = host.api.replace(/\/+$/, "") + (github ? "/repos/" + segments(repo) : "/projects/" + enc(repo) + "/repository");
    const headers: Record<string, string> = { Accept: "application/json" };
    if (host.authenticated) {
      const token = tokens.get(host.kind)!;
      if (github) headers.Authorization = "Bearer " + token;
      else headers["PRIVATE-TOKEN"] = token;
    }
    const signal = AbortSignal.timeout(12000);
    const get = async (suffix: string) => boundedJson(await transport(base + suffix, { headers, signal, redirect: "error" }));
    try {
      // Explicit public-only use of the existing github.com import credential.
      if (!host.authenticated && host.host === "github.com" && github && host.api === "https://api.github.com"
          && env.KNOWLEDGE_CODE_PUBLIC_GITHUB_AUTH === "true" && env.KNOWLEDGE_GITHUB_TOKEN) {
        headers.Authorization = "Bearer " + env.KNOWLEDGE_GITHUB_TOKEN;
        const info = z.object({ private: z.literal(false), visibility: z.literal("public") });
        if (!info.safeParse(await get("")).success) throw missing();
      }
      const metadata = await get("/commits/" + ref);
      const gh = github ? githubCommit.parse(metadata) : null;
      const gl = !github ? gitlabCommit.parse(metadata) : null;
      const full = gh?.sha ?? gl!.id;
      if (!full.startsWith(ref)) throw missing();
      const data = file.safeParse(await get((github ? "/contents/" + segments(path) : "/files/" + enc(path)) + "?ref=" + full));
      if (!data.success || data.data.size > 1048576) throw tooLarge();
      const bytes = Buffer.from(data.data.content, "base64");
      if (bytes.length !== data.data.size || bytes.includes(0)) throw invalid();
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { throw new PreviewError(422, "仅支持 UTF-8 文本"); }
      const lines = text.split(/\r?\n/);
      if (lines.at(-1) === "") lines.pop();
      if (end > lines.length) throw invalid();
      const first = Math.max(1, start - before), last = Math.min(lines.length, end + after);
      if (last - first >= 200) throw tooLarge();
      const result = { repo, path, sha: full, start, end, first, total: lines.length, lines: lines.slice(first - 1, last) };
      if (view === "source") return result;
      const parents = gh?.parents.map(p => p.sha) ?? gl!.parent_ids;
      if (parents.length > 1) throw unavailable();
      let patch = gh?.files?.find(f => f.filename === path)?.patch;
      if (gl) {
        const changes = gitlabDiff.parse(await get("/commits/" + full + "/diff?per_page=100"));
        const change = changes.find(f => f.new_path === path);
        if (change && !change.collapsed && !change.too_large) patch = change.diff;
      }
      if (!patch || !completePatch(patch)) throw unavailable();
      return { ...result, patch, parent: parents[0] };
    } catch (error) {
      if (error instanceof PreviewError) throw error;
      if (signal.aborted) throw new PreviewError(504, "源码请求超时");
      throw new PreviewError(502, "源码服务暂不可用");
    }
  };
}
