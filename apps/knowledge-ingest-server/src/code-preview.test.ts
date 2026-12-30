import { describe, expect, it, vi } from "vitest";
import { createCodePreview } from "./code-preview.js";

const sha = "a".repeat(40);
const parent = "b".repeat(40);
const path = "src/a b.ts";
const url = `https://github.com/demo/lib/blob/${sha}/src/a%20b.ts#L2-L3`;
const patch = "@@ -1 +1,2 @@\n first\n+two";
const source = Buffer.from("first\r\ntwo\r\nthree\r\nlast\r\n");
const file = { encoding: "base64", size: source.length, content: source.toString("base64") };
const commit = { sha, parents: [{ sha: parent }], files: [{ filename: path, patch }] };

function replies(...values: unknown[]) {
  return vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) => {
    const v = values.shift();
    return v instanceof Response ? v : Response.json(v);
  });
}

describe("code reference preview", () => {
  it("pins short GitHub refs, bounds CRLF excerpts and returns a file-specific patch", async () => {
    const transport = replies(commit, file, commit, file);
    const preview = createCodePreview("test", {}, transport);
    const result = await preview({ url: url.replace(sha, sha.slice(0, 9)), before: 0, after: 0 });
    expect(result).toMatchObject({ sha, start: 2, end: 3, first: 2, total: 4, lines: ["two", "three"] });
    expect(transport.mock.calls[1][0]).toBe("https://api.github.com/repos/demo/lib/contents/src/a%20b.ts?ref=" + sha);
    expect(transport.mock.calls[0][1]).toMatchObject({ redirect: "error", headers: { Accept: "application/json" } });
    expect(await preview({ url, view: "diff" })).toMatchObject({ parent, patch });
  });

  it("supports nested GitLab groups, trusted origins and isolated credentials", async () => {
    const host = { kind: "gitlab", host: "lab.example.org", api: "https://lab.example.org/api/v4",
      repos: ["group/sub/lib"], authenticated: true };
    const env = { KNOWLEDGE_CODE_HOSTS: JSON.stringify([host, { kind: "gitlab", host: "gitlab.com", api: "https://gitlab.com/api/v4" }]),
      KNOWLEDGE_CODE_GITLAB_TOKEN: "private" };
    const meta = { id: sha, parent_ids: [parent] };
    const transport = replies(meta, file, [{ new_path: path, diff: patch }], meta, file);
    const preview = createCodePreview("nondefault", env, transport);
    const ref = url.replace("github.com/demo/lib/", "lab.example.org/group/sub/lib/-/").replace("-L3", "-3");
    await expect(preview({ url: ref, view: "diff" })).resolves.toMatchObject({ patch, parent });
    expect(transport.mock.calls[1][0]).toBe("https://lab.example.org/api/v4/projects/group%2Fsub%2Flib/repository/files/src%2Fa%20b.ts?ref=" + sha);
    expect(transport.mock.calls[0][1]?.headers).toHaveProperty("PRIVATE-TOKEN", "private");
    await preview({ url: ref.replace("lab.example.org", "gitlab.com") });
    expect(transport.mock.calls[3][1]?.headers).not.toHaveProperty("PRIVATE-TOKEN");
    await expect(preview({ url: ref.replace("/sub/", "/other/") })).rejects.toMatchObject({ status: 404 });
    expect(() => createCodePreview("dev-token", env)).toThrow();
    expect(() => createCodePreview("test", { ...env, KNOWLEDGE_CODE_HOSTS: JSON.stringify([{ ...host, repos: [] }]) })).toThrow();
  });

  it("rejects untrusted destinations and invalid paths before network access", async () => {
    const transport = replies();
    for (const v of ["http://github.com", "https://user@github.com", "https://github.com.example", "https://127.0.0.1"]) {
      await expect(createCodePreview("test", {}, transport)({ url: url.replace("https://github.com", v) })).rejects.toThrow();
    }
    for (const v of ["../", "%2e%2e/", "%2F", "a%5cb", "%00", "%252e"]) {
      await expect(createCodePreview("test", {}, transport)({ url: url.replace("src/", v) })).rejects.toThrow();
    }
    for (const v of [url.replace(sha, "main"), url.replace("L2-L3", "L0"), url.replace("L2-L3", "L5-2")]) {
      await expect(createCodePreview("test", {}, transport)({ url: v })).rejects.toThrow();
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("checks public visibility before using the opt-in GitHub quota for files", async () => {
    const env = { KNOWLEDGE_CODE_PUBLIC_GITHUB_AUTH: "true", KNOWLEDGE_GITHUB_TOKEN: "quota" };
    const transport = replies({ private: true }, { private: false, visibility: "public" }, commit, file);
    const preview = createCodePreview("test", env, transport);
    await expect(preview({ url })).rejects.toMatchObject({ status: 404 });
    expect(transport).toHaveBeenCalledTimes(1);
    await expect(preview({ url })).resolves.toMatchObject({ sha });
    expect(transport.mock.calls[0][0]).toBe("https://api.github.com/repos/demo/lib");
    expect(transport.mock.calls[0][1]?.headers).toHaveProperty("Authorization", "Bearer quota");
  });

  it("handles Enterprise base paths and refuses truncated hunks", async () => {
    const host = { kind: "github", host: "hub.example.org", api: "https://hub.example.org/api/v3" };
    const transport = replies({ ...commit, files: [{ filename: path, patch: "@@ -1 +1,2 @@\n-old\n+incomplete" }] }, file);
    const preview = createCodePreview("test", { KNOWLEDGE_CODE_HOSTS: JSON.stringify([host]) }, transport);
    await expect(preview({ url: url.replace("github.com", host.host), view: "diff" })).rejects.toMatchObject({ status: 422 });
    expect(transport.mock.calls[0][0]).toBe(host.api + "/repos/demo/lib/commits/" + sha);
  });

  it("never falls back to a different revision or leaks upstream errors", async () => {
    const run = (...data: unknown[]) => createCodePreview("test", {}, replies(...data))({ url, view: "diff" });
    await expect(run({ ...commit, sha: parent })).rejects.toMatchObject({ status: 404 });
    await expect(run(new Response("secret", { status: 429 }))).rejects.toMatchObject({ status: 429 });
    await expect(run(commit, { ...file, size: 2000000 })).rejects.toMatchObject({ status: 413 });
    await expect(run(commit, { ...file, size: 1, content: "AA==" })).rejects.toThrow();
    await expect(run({ ...commit, files: [] }, file)).rejects.toMatchObject({ status: 422 });
    await expect(run({ ...commit, parents: [{ sha }, { sha: parent }] }, file)).rejects.toMatchObject({ status: 422 });
  });
});
