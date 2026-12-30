# Knowledge Suite

Clip web pages into clean Markdown, with full-text search, reader mode, and
optional AI summaries — all running locally on your machine.

## Quick Start

```bash
make setup    # install dependencies + build
make dev      # start the server (Docker, http://127.0.0.1:18765)
make down     # stop the server
```

In Chrome, open `chrome://extensions`, enable **Developer mode**,
then **Load unpacked** → select `apps/knowledge-web-clipper/dist`.

That's it. Open any web page, click the extension icon to open the side panel,
and start clipping.

To rebuild after code changes:

```bash
make rebuild      # rebuild extension + Docker image + restart server
```

Or just rebuild the extension:

```bash
make build-extension
```

Then click **Reload** on the extension card in `chrome://extensions`.

Run `make help` to see all available targets.

## Features

### Web Clipping

The side panel supports two input modes:

- **Current HTML** — sends the browser-rendered page HTML to the local server.
  Works for any page, including `file://` and authenticated sites.
- **Server Fetch** — the server fetches the URL directly. Faster and cleaner
  for public pages.

You can preview the parsed Markdown before saving. If the parser produces
multiple candidates, switch between them in the preview dropdown and save the
best one.

### Extension Capture (no per-run prompt)

Chrome asks for confirmation on every new DevTools client, so the CDP path needs
one click per run. The `knowledge-capture-relay` extension removes that prompt:
it keeps a single WebSocket to the local server and captures allow-listed pages
on request.

```bash
# One-time setup:
#   chrome://extensions -> enable Developer mode ->
#   Load unpacked -> apps/knowledge-capture-relay
# See apps/knowledge-capture-relay/manifest.json for allowed sites.

npm run capture -- https://www.xiaoheihe.cn/app/bbs/link/196383163 --save
npm run capture -- <url> --quiet
```

The extension opens a background tab, waits for the DOM to settle, and returns
the rendered snapshot. The server then parses it with the same adapters used by
the web clipper, so nothing leaves the machine. Add `--quiet` to reduce the
output to a single line.

Full walkthrough, token cost, latency and security notes:
[docs/capture-pipeline.zh-CN.md](docs/capture-pipeline.zh-CN.md).

### Saved Clips

Switch to the **Saved** tab to browse all previously saved clips. Each clip
shows title, URL, state (Parsed / Raw only), and timestamps. Use the
**More** menu to copy Markdown, delete, or purge a clip.

Reader/List caching, weak-network behavior, and cache limits are described in
[docs/reader-weak-network.zh-CN.md](docs/reader-weak-network.zh-CN.md).

### Search Mode

`KNOWLEDGE_SEARCH` controls the derived retrieval index:

- `fts` (default): build chunks and a SQLite FTS5 index. Chinese queries of
  three or more characters use the trigram index; one- and two-character
  queries fall back to a `LIKE` scan.
- `off`: storage-only deployments (for example a cloud mirror). No chunks or
  FTS rows are written and `/api/search`, `/api/context` return
  `retriever: "disabled"` with empty results.
- `hybrid`: FTS plus vector recall, fused with reciprocal rank fusion
  (`k=60`). Requires `KNOWLEDGE_EMBEDDINGS=ollama`. If Ollama is offline the
  query degrades to FTS instead of failing; vector-only rows must reach
  cosine similarity `0.2`.

Embedding settings (used by `hybrid` and by the reindex commands):

- `KNOWLEDGE_EMBEDDINGS` — `none` (default) or `ollama`. The bundled
  `docker-compose.yml` defaults to `ollama` for local use.
- `KNOWLEDGE_EMBEDDING_MODEL` — `bge-m3` (1024 dimensions, L2-normalized).
- Chunk text is embedded as `title + heading path + text`.
- Vectors are stored per model in `chunk_embeddings`; switching models keeps
  old vectors instead of deleting them.
- The server calls Ollama directly at `POST /api/embed`. Ingest never blocks
  on Ollama: a failed embedding leaves the chunk pending for the next
  reindex.

If you switch from `off` to `fts` or `hybrid`, rebuild the derived index:

```bash
npm run search:reindex
```

The same maintenance is available over HTTP:

```bash
curl -X POST -H "Authorization: Bearer dev-token" http://127.0.0.1:18765/api/search/reindex
curl -X POST -H "Authorization: Bearer dev-token" "http://127.0.0.1:18765/api/embeddings/reindex?force=true"
```

Each registered `category` has a main SQLite database and ten item-routed search
shards directly under `<storeRoot>/index/<category>/`. For example,
`index/default/default.main.sqlite3` stores Reader metadata and
`index/default/default.search.000100.sqlite3` stores one search shard. The adjacent
`search-shards.json` maps item hash ranges to shard files. Raw captures, parsed
documents, annotations, and assets remain in the shared content directories.
See [SQLite storage layout and sharding](docs/sqlite-storage-layout.zh-CN.md)
for the table ownership, routing, and schema handling details.

`KNOWLEDGE_CATEGORIES` registers the available categories before startup;
`default` is required and `bot` is registered by default. An omitted category
uses only `default`. Item categories do not change after import, and
category-specific API requests read or write one category at a time.
`/api/categories` returns the registry; the Clipper Saved Items page defaults
to `default` and lets the reader select one registered category from the
control at the top right.

### Reader

Open any saved document in the reader (`reader.html`) for a focused reading
experience:

- **Document outline** — navigate by heading structure in the left sidebar.
- **Inline translation** — render translations written by an external agent
  under the matching source sections; the reader itself has no translate button.
- **Code preview** — Hover over a GitHub or GitLab commit permalink with a line anchor to preview the excerpt. Pin it to compare with another reference, or inspect the file patch. [Configuration and limits](docs/code-reference-preview.zh-CN.md).
- **Copy Markdown** — one-click copy of the full document.
- **Reparse** — re-process the raw document with updated parser code.

### Reader Translation

The Reader renders translations under the source blocks of a non-Chinese
document. There is no translate button in the Reader: an external agent
(Codex, Claude, or any MCP client) writes the translation through the MCP
server, and the Reader picks it up on open. Translations are stored per
category in the main SQLite database, survive restarts, and can be updated or
deleted per section without touching the source document, annotations, search
or Markdown export.

The MCP tools are `list_knowledge_translations`, `get_knowledge_translation`,
`get_knowledge_translation_source`, `save_knowledge_translation` and
`delete_knowledge_translation`. `save_knowledge_translation` takes one or more
contiguous source section IDs plus Markdown, so the agent can translate a
whole document, resume a large one in chunks, or revise a single section. The
source tool returns the section-serialized document, chunked by section
boundary with context, when the document is too large for one response.

Translation storage does not depend on the chat provider, so
`KNOWLEDGE_AI_ENABLED` can stay `false`; `KNOWLEDGE_TRANSLATION_ENABLED`
alone controls the translation routes. See
[docs/reader-translation.zh-CN.md](docs/reader-translation.zh-CN.md).

### Search

Full-text search across all saved documents via `/api/search`.
Context retrieval (`/api/context`) returns relevant chunks for RAG-style
queries.

### Annotations

Highlight text, attach a note, or create a todo from the selection
toolbar. Notes and todos support multi-line editing in place, todos can be
checked off, and every annotation is editable or deletable from the
annotations panel. The annotations page provides a document-wide index
with filters by highlight, note, and todo.

### Cloud Mirror Sync

The server can pull a one-way mirror from another Knowledge Suite instance
once a day. The remote instance is the read-only source; the local store
rebuilds its own chunks, FTS rows, and embeddings. See
[docs/knowledge-sync.zh-CN.md](docs/knowledge-sync.zh-CN.md).

### Batch Import

Import existing content in bulk:

```bash
make import-calibre ROOT=/path/to/calibre/library   # EPUB library
make import-html ROOT=/path/to/html/files            # HTML directory
make import-urls FILE=urls.txt                        # URL list
```

### Settings

Open the extension options page (`chrome://extensions` → **Details** →
**Extension options**) to configure:

- Server URL and token
- Default input mode and auto-refresh behavior
- Saved list limit and panel defaults
- Store maintenance (scan, clear, purge)

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `KNOWLEDGE_HOST` | `127.0.0.1` | Server bind address |
| `KNOWLEDGE_PORT` | `18765` | Server port |
| `KNOWLEDGE_TOKEN` | `dev-token` | Bearer token for API auth |
| `KNOWLEDGE_CATEGORIES` | `default,bot` | Comma-separated registered database categories; `default` is required |
| `KNOWLEDGE_SEARCH` | `fts` | Retrieval mode: `off`, `fts`, or `hybrid` |
| `KNOWLEDGE_EMBEDDINGS` | `none` | Embedding provider: `none` or `ollama` (hybrid requires `ollama`) |
| `KNOWLEDGE_EMBEDDING_BASE_URL` | `http://127.0.0.1:11434` | Ollama base URL |
| `KNOWLEDGE_EMBEDDING_MODEL` | `bge-m3` | Embedding model name |
| `KNOWLEDGE_EMBEDDING_DIM` | `1024` | Expected vector dimension |
| `KNOWLEDGE_EMBEDDING_BATCH_SIZE` | `16` | Texts per embed request |
| `KNOWLEDGE_EMBEDDING_TIMEOUT_MS` | `60000` | Embedding request timeout |
| `KNOWLEDGE_SYNC_SOURCE_URL` | unset | Remote Knowledge Suite base URL; enables one-way pull when set with a token |
| `KNOWLEDGE_SYNC_SOURCE_TOKEN` | unset | Bearer token for the remote source; leave unset on the cloud source |
| `KNOWLEDGE_SYNC_AT` | `19:00` | Daily local time for the scheduled pull |
| `KNOWLEDGE_SYNC_TIMEOUT_MS` | `300000` | Per-request timeout for sync, including package downloads |
| `TZ` | `Asia/Shanghai` | Container timezone used to interpret `KNOWLEDGE_SYNC_AT` |
| `KNOWLEDGE_AI_ENABLED` | `false` | Enable the local translation model provider |
| `KNOWLEDGE_AI_PROVIDER` | `ollama` | `ollama`, `openai-compatible`, or `anthropic` |
| `KNOWLEDGE_AI_BASE_URL` | `http://127.0.0.1:11434` | Chat provider base URL |
| `KNOWLEDGE_AI_API_KEY` | unset | Provider API key; server-side only |
| `KNOWLEDGE_AI_MODEL` | `qwen2.5:7b` | Default chat model |
| `KNOWLEDGE_AI_TEMPERATURE` | `0.2` | Chat temperature |
| `KNOWLEDGE_AI_TIMEOUT_MS` | `120000` | One model request timeout |
| `KNOWLEDGE_AI_CONCURRENCY` | `1` | Global model-call concurrency |
| `KNOWLEDGE_AI_ALLOW_REMOTE` | `false` | Required before sending text to a non-local provider |
| `KNOWLEDGE_TRANSLATION_ENABLED` | `true` | Enable translation routes and MCP storage; independent of AI |
| `KNOWLEDGE_TRANSLATION_TARGET_LANG` | `zh-CN` | Default target language |
| `KNOWLEDGE_TRANSLATION_MODEL` | `KNOWLEDGE_AI_MODEL` | Legacy local-generation model override |
| `KNOWLEDGE_TRANSLATION_PART_CHARS` | `2200` | Legacy local-generation part size |
| `KNOWLEDGE_TRANSLATION_MAX_PART_SECTIONS` | `8` | Legacy local-generation section cap |
| `KNOWLEDGE_TRANSLATION_MIN_PART_CHARS` | `300` | Legacy local-generation merge threshold |
| `KNOWLEDGE_TRANSLATION_OVERSIZE_SPLIT_FACTOR` | `1.8` | Legacy local-generation split factor |
| `KNOWLEDGE_TRANSLATION_CONCURRENCY` | `1` | Legacy local-generation concurrency |
| `KNOWLEDGE_TRANSLATION_PROMPT_VERSION` | `tr-v2` | Legacy local-generation cache key |
| `KNOWLEDGE_AI_OLLAMA_*` | unset | Legacy alias for the provider settings above |
| `KNOWLEDGE_FETCH_TIMEOUT_MS` | `15000` | Server fetch timeout |
| `KNOWLEDGE_MAX_HTML_BYTES` | `10485760` | Max HTML payload size |
| `KNOWLEDGE_GITHUB_TOKEN` | unset | Optional runtime-injected GitHub token for private repository Markdown |
| `GITHUB_API_URL` | `https://api.github.com` | GitHub API base URL |
| `KNOWLEDGE_MAX_GITHUB_FILES` | `100` | Max Markdown files in one GitHub import |
| `KNOWLEDGE_MAX_GITHUB_MARKDOWN_BYTES` | `5242880` | Max Markdown bytes in one GitHub import |
| `KNOWLEDGE_MAX_GITHUB_ASSET_REFERENCES` | `500` | Max referenced images in one GitHub import |
| `KNOWLEDGE_MAX_GITHUB_ASSET_BYTES` | `20971520` | Max private image proxy response size |

## Server Management

The optional `vps-tunnel` Compose profile keeps a restricted SSH reverse
tunnel open from the local Knowledge Suite to `vps-main`. The sidecar restarts
after dropped SSH connections and Docker restarts. To enable it, set
`COMPOSE_PROFILES=vps-tunnel` in `.env`, then run:

```bash
docker compose up -d --build knowledge-vps-tunnel
```

The sidecar reads the dedicated key from
`%USERPROFILE%\.ssh\knowledge-suite-vps-tunnel` and the pinned VPS host key
from `%USERPROFILE%\.ssh\known_hosts`. To disable it, remove
`vps-tunnel` from `COMPOSE_PROFILES`, then stop the sidecar:

```bash
docker compose --profile vps-tunnel stop knowledge-vps-tunnel
```

The local computer must remain on and connected for the public endpoint to
serve requests.

See the [vps-main reverse tunnel guide](docs/vps-main-tunnel.zh-CN.md) for the
request path, network rules, and troubleshooting steps.

The server always runs in Docker:

```bash
make dev             # start (no AI)
make dev-ai          # start (with AI, requires Ollama)
make down            # stop
make logs            # tail logs
make rebuild         # rebuild extension + image + restart
make rebuild-ai      # same, with AI
```

With a custom token:

```bash
SERVER_TOKEN="your-token" make dev
```

GitHub Markdown imports use `owner`, `repo`, `ref`, and a repository-relative `path`. The path may be a Markdown file or any nested directory; directory imports recurse through `.md` and `.markdown` files. For private repositories, inject a read-only GitHub token only at server runtime:

```bash
KNOWLEDGE_GITHUB_TOKEN="github_pat_..." make dev
```

GitHub Markdown images are not copied into the Knowledge Store. Public repository images use a commit-pinned `raw.githubusercontent.com` URL. Private repository images are fetched on demand through the authenticated Knowledge Server proxy, so the GitHub token never reaches the browser or the Store.

The server persists data in `./knowledge-store/`. To reset:

```bash
make clean-store
```

To inspect legacy Markdown files and compare them with their Document JSON
derivatives, run the dry-run maintenance command:

```bash
npm run markdown:rewrite -- --store ./knowledge-store
```

Add `--write` only after reviewing the report to rewrite the derived Markdown
files. The command never changes Document JSON, annotations, chunks, or item
state.

## Project Links

- [API Reference](https://github.com/convexwf/uknowledge/blob/master/doc-rules/doc/uknowledge/knowledge-ingest-server-api-reference.md)
- [Roadmap](ROADMAP.md)
- [Technical Design Docs](https://github.com/convexwf/uknowledge/tree/master/doc-rules/doc/uknowledge)
