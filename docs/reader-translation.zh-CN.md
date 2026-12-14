# Reader 翻译功能设计

## 文档信息

| 项目 | 内容 |
| --- | --- |
| **文档标题** | Reader 翻译功能设计 |
| **文档版本** | v0.2 |
| **创建日期** | 2026-12-12 |
| **更新日期** | 2026-12-13 |
| **文档作者** | knowledge-suite contributors |
| **文档类型** | 技术设计 |
| **参考资料** | `docs/semantic-search.zh-CN.md`、`docs/sqlite-storage-layout.zh-CN.md`、`docs/reader-weak-network.zh-CN.md` |

> 实现状态（2026-12-13）：v0.2 改为“外部 Agent 写入译文”模式。Reader 不再提供翻译按钮、语言选择和任务进度；译文由 MCP 工具按 section 写入。翻译存储与 AI Provider 解耦，v22 翻译表、IndexedDB v2 缓存和解析清洗继续复用。AI 摘要保留在 `feat/ai-summary`；本地模型翻译代码暂时保留但不再暴露入口。

## 目录

- [背景与目标](#背景与目标)
- [现状与约束](#现状与约束)
- [关键决策](#关键决策)
- [总体架构](#总体架构)
- [外部 Agent 工作流（v0.2）](#外部-agent-工作流v02)
- [数据模型](#数据模型)
- [SQLite 迁移链](#sqlite-迁移链)
- [分块与对齐](#分块与对齐)
- [生成链路（本地模型遗留）](#生成链路本地模型遗留v02-不再暴露)
- [模型 Provider 中间层](#模型-provider-中间层)
- [HTTP API](#http-api)
- [Reader 交互](#reader-交互)
- [缓存、同步与检索](#缓存同步与检索)
- [AI 摘要下线](#ai-摘要下线)
- [失败与恢复（本地模型遗留）](#失败与恢复本地模型遗留)
- [测试与验收](#测试与验收)
- [实施顺序与工作量（v0.2）](#实施顺序与工作量v02)
- [待确认项](#待确认项)
- [参考](#参考)

## 背景与目标

knowledge-suite 的 Reader 已经支持保存、阅读、标注、搜索和阅读进度，但没有翻译能力。英文长文只能直接阅读；现有 AI 摘要以标题为单位生成摘要，README 将其标为 experimental，实际使用价值有限。本方案同时处理三件事：

1. 在 Reader 中为非中文文档增加内联中文翻译。
2. 把译文生产交给外部 Agent（Codex、Claude 等），由 MCP 工具直接新增、修改、删除译文；服务端不再依赖本地模型。
3. 从主分支下线 AI 摘要，代码快照保留在独立分支。

目标：

- 非中文文档按源 section 顺序内联显示中文译文；Reader 打开时自动展示已有译文。
- 译文块数量由源 section 字数决定：短 section 合并，长 section 单独成块。
- 译文持久化，Agent 可按 section 增量写入、更新和删除；旧译文可离线缓存。
- 翻译存储与 AI Provider 解耦；未开启 AI 时译文 API 和 MCP 工具仍可用。
- 不引入服务端内部定时器。生成由 Agent、MCP 工具或外部 cron 触发。

非目标：

- v0.2 不在 Reader 内提供翻译按钮、语言选择或任务进度。
- 不翻译代码块。
- 译文不进入全文检索、离线包和 Markdown 导出。
- 不做本地到远端的同步。

## 现状与约束

- `KnowledgeDocument.sections` 是扁平有序数组，不是树。heading 与后续正文的归属关系只能在消费时按 heading level 重建；`section_id` 是内容哈希，正文一变 id 就变。
- `KnowledgeDocument.meta.language` 已存在，来源包括 HTML `lang`、Defuddle、Markdown frontmatter 和 EPUB `dc:language`，可用于判断是否需要翻译。
- Reader 的 `renderDocument()` 会先 `replaceChildren()`，再按 sections 顺序逐个渲染。每个顶层块带 `data-section-id`，供 Outline、阅读进度和标注定位；当前没有 section 级 wrapper。
- 现有 AI 摘要不是内联块，而是 `type=summary` 的 annotation，以标题前的 ◈ 图标和弹层展示。翻译需要真正的内联块，不能复用这套展示方式。
- annotations 表还会双写 `annotations/<docId>.json`。译文较长，塞进 annotations 会放大 bootstrap、sync、MCP 和 annotations 列表四条读路径。
- 旧版标题摘要直接调用 Ollama。翻译的模型适配器放在 `ai/provider/`。
- 每个 category 的主库是 `<storeRoot>/index/<category>/<category>.main.sqlite3`，当前 `PRAGMA user_version = 21`。`initializeSchema()` 只处理 20→21，其他非零版本直接报错。
- Ollama 默认单槽，本地模型翻译需要限制并发。
- 默认 `KNOWLEDGE_AI_ENABLED=false`。Reader 的 AI 按钮不做能力探测，点击后才失败。
- 仓库约定：不引入服务端内部调度；后台能力由用户、Agent、MCP 或外部 cron 触发。

## 关键决策

| 决策点 | 结论 | 理由 |
| --- | --- | --- |
| 存储 | 每个 category 主库新增 `translations` 和 `translation_parts` 两张表 | 译文是派生数据，不应混进 annotations；两表能表达计划、分块、状态和多语言 |
| 数据库文件 | 不新建 `.sqlite3` 文件 | 主库迁移链修好后，新表成本低于 CategoryStore、备份、清理和跨文件一致性的接线 |
| 生成方式 | 外部 Agent 通过 MCP 按 section 写入 Markdown | 不再把模型质量绑定在服务端；Agent 可以利用全文上下文自行分块和修订 |
| 输出格式 | 结构化 `blocks-v1` JSON，不存 Markdown | 列表、表格、图注可保真；渲染全部走 TextNode/受限 inline，不执行 HTML |
| 写入接口 | MCP + `PUT/DELETE /translations/units`，按 section 操作 | Agent 可以增量新增、修改、删除；服务端不信任客户端位置元数据 |
| 模型调用 | 译文读写不依赖 `ChatProvider`；本地模型任务代码保留但不再暴露 | 关闭 AI 时 MCP 写入和 Reader 展示仍可用 |
| 远端模型 | 非 localhost 地址必须显式 `KNOWLEDGE_AI_ALLOW_REMOTE=true` | 保持默认本地隐私承诺，避免文档内容被意外发送到外部 |
| AI 摘要 | 快照到 `feat/ai-summary`，主分支删除生成入口，保留 legacy summary 只读 | 功能价值不足，但旧数据不能因为 schema 删类型而损坏 |
| 迁移 | 改成 20→21→22 的顺序链 | 只 bump 常量会让 v21 库打不开、v20 库漏建表 |
| Reader 形态 | 被动展示，无按钮/语言选择/进度条；按 section 字数分组 | 入口交给 Agent，阅读界面保持干净，短 section 不产生碎片块 |

## 总体架构

```mermaid
flowchart LR
    A[外部 Agent<br/>Codex / Claude] -->|MCP tools| M[MCP Server]
    M -->|GET source / GET translation| API[Ingest Server API]
    M -->|PUT / DELETE units| API
    API --> SVC[TranslationService<br/>存储与校验]
    SVC --> DB[(category main SQLite<br/>translations / translation_parts)]
    R[Reader<br/>reader.html] -->|GET translations bundle| API
    R -->|自动展示| DOM[内联译文块]
    SVC -.可选.-> PROV[ChatProvider<br/>本地模型，暂不暴露]
```

服务端只做参数校验、Markdown 解析、持久化和读取；译文内容由外部 Agent 生成。Reader 先渲染原文，再异步加载译文 bundle，按 section 字数分组后自动插入，不阻塞首屏。

## 外部 Agent 工作流（v0.2）

### MCP 工具

| 工具 | 作用 |
| --- | --- |
| `list_knowledge_translations` | 查看文档已有哪些目标语言、完成数量和更新时间 |
| `get_knowledge_translation` | 读取一个目标语言的 bundle、section 覆盖情况和 `missingSectionIds` |
| `get_knowledge_translation_source` | 读取翻译源文；小文档一次返回全文，大文档按 section 边界分块 |
| `save_knowledge_translation` | 按 section 写入 Markdown；服务端解析成 `blocks-v1`，标记 `origin=human` |
| `delete_knowledge_translation` | 按 section/part 删除，或删除整个目标语言 |

`save_knowledge_translation` 的输入是 section 数组，而不是整篇纯文本：

```json
{
  "itemId": "url:sha256:...",
  "targetLang": "zh-CN",
  "replace": false,
  "model": "codex",
  "sections": [
    { "sectionIds": ["s-..."], "markdown": "## 标题\n\n译文……" }
  ]
}
```

- 一个 unit 默认对应一个 section；也允许一组连续 section。
- 服务端从文档计算 `source_hash`、`source_chars`、起止索引和 heading path，不信任客户端提供的位置元数据。
- `replace=false` 只覆盖请求涉及的 section；`replace=true` 清空该目标语言后重写。
- 写接口的 `target_lang` 必须是合法语言标签（如 `zh-CN`、`ja`）；非法值返回 `400 invalid_target_lang`，不会静默回退到默认语言，避免误写或误删默认译文。
- Markdown 会经过现有 parser 清洗：剥离 prompt 回显、图片、HTML 和分隔符，再写成 `blocks-v1`。
- `origin=human` 的 part 不会被后续 AI 任务覆盖，但允许后续 MCP 写入更新。

### 翻译源文

`get_knowledge_translation_source` 调用 `GET /api/items/:itemId/translation-source` 或文档维度接口，返回：

```json
{
  "docId": "...",
  "sourceLang": "en",
  "totalSections": 96,
  "totalChars": 182340,
  "complete": false,
  "nextCursor": "s-...",
  "outline": [{ "sectionId": "s-...", "level": 2, "title": "Methods", "index": 12 }],
  "contextBefore": "上一块末尾的源文……",
  "sections": [
    {
      "sectionId": "s-...",
      "index": 12,
      "type": "paragraph",
      "level": null,
      "headingPath": ["Methods"],
      "sourceChars": 812,
      "markdown": "源文内容……"
    }
  ]
}
```

- `maxChars` 默认 80000，最大 200000；文档在限制内时 `complete=true`，一次拿到全文。
- 超过限制时按 section 边界切块，返回 `nextCursor`；单 section 超长时整段返回，不截断。
- `sectionIds` 用于只取指定 section；`contextChars` 控制 `contextBefore` 长度。
- `markdown` 是翻译后的 section 序列化结果，包含 heading、段落、列表、表格和图注；代码、纯图片和已是目标语言的 section 会被跳过。

### 推荐 Agent 流程

1. `get_knowledge_document` 或 `get_knowledge_translation_source` 获取全文/分块和页码范围。
2. `get_knowledge_translation` 查看已覆盖 section 和 `missingSectionIds`。
3. Agent 自行翻译，按 section 调用 `save_knowledge_translation` 写回。
4. 需要改译或删除时，用同一个 save/delete 工具按 section 操作。
5. 大文档分块翻译时，携带上一块的 `contextBefore` 和 `headingPath`，保持术语和语气一致。

## 数据模型

两张表位于每个 category 的主库，与 `annotations` 同库，随 category 天然隔离。

```sql
CREATE TABLE IF NOT EXISTS translations (
  translation_id  TEXT PRIMARY KEY,
  doc_id          TEXT NOT NULL,
  item_id         TEXT NOT NULL,
  target_lang     TEXT NOT NULL,
  source_lang     TEXT,
  model           TEXT NOT NULL,
  prompt_version  TEXT NOT NULL,
  plan_hash       TEXT NOT NULL,
  unit_count      INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'planned',
  error           TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE(doc_id, target_lang)
);

CREATE TABLE IF NOT EXISTS translation_parts (
  part_id             TEXT PRIMARY KEY,
  translation_id      TEXT NOT NULL,
  doc_id              TEXT NOT NULL,
  target_lang         TEXT NOT NULL,
  part_index          INTEGER NOT NULL,
  scope_section_id    TEXT,
  start_section_id    TEXT NOT NULL,
  end_section_id      TEXT NOT NULL,
  start_section_index INTEGER NOT NULL,
  end_section_index   INTEGER NOT NULL,
  section_ids_json    TEXT NOT NULL,
  source_hash         TEXT NOT NULL,
  source_chars        INTEGER NOT NULL,
  source_lang         TEXT,
  content             TEXT,
  content_format      TEXT NOT NULL DEFAULT 'blocks-v1',
  status              TEXT NOT NULL DEFAULT 'pending',
  origin              TEXT NOT NULL DEFAULT 'ai',
  attempts            INTEGER NOT NULL DEFAULT 0,
  error               TEXT,
  edited_at           TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  FOREIGN KEY(translation_id) REFERENCES translations(translation_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_translation_parts_unit
  ON translation_parts(translation_id, part_index);
CREATE INDEX IF NOT EXISTS idx_translation_parts_doc_lang_status
  ON translation_parts(doc_id, target_lang, status);
```

状态取值：

- `translations.status`：`planned`、`running`、`partial`、`done`、`failed`、`cancelled`、`stale`。
- `translation_parts.status`：`pending`、`running`、`done`、`failed`、`stale`。

`content` 只允许白名单块：

```json
{
  "v": 1,
  "blocks": [
    {"k": "h", "lvl": 2, "t": "标题译文"},
    {"k": "p", "t": "段落译文"},
    {"k": "ul", "items": ["项 1", {"t": "父项", "items": ["子项"]}]},
    {"k": "bq", "t": "引用译文"},
    {"k": "table", "rows": [["表头一", "表头二"], ["单元格一", "单元格二"]]},
    {"k": "cap", "t": "图注译文"}
  ]
}
```

`t` 内只允许 Reader 现有 inline 子集：反引号 code span、`[text](url)`、`$...$`、`\(...\)`。URL 只允许 http/https/mailto/#。不存 HTML，不存 `h1`-`h3` 元素。

不变式：

- 一个 `(doc_id, target_lang)` 只有一行 `translations`；一个 `(translation_id, part_index)` 只有一行 `translation_parts`。
- part 之间不重叠、不遗漏、按 `part_index` 单调；同一锚点可以挂多个 part（超长 section 被切）。
- 译文绝不写入 `document.sections`、`DocumentSection.annotations` 或 annotations 表。
- 删除文档、清空 store、reparse 时必须同步清理或迁移翻译行。

## SQLite 迁移链

### 当前行为

`STORE_SCHEMA_VERSION = 21`，[store.ts](../apps/knowledge-ingest-server/src/store.ts) 的 `initializeSchema()` 只处理三种情况：

- `user_version = 21`：直接返回。
- `user_version = 20`：执行 `migrateStoreSchema20()`，把 `user_version` 写成 21。
- `user_version = 0` 且没有表：创建最新结构，写成 21。
- 其他非零版本：抛 `Unsupported store schema version`。

这套逻辑不能直接加 22：

- 现有 v21 库会被判定为不支持，服务无法启动。
- 旧 v20 库会跑 20 的迁移，然后把版本写成 22，但 22 的新表没有创建，第一次写译文时报 `no such table`。

### 目标行为

```ts
const STORE_SCHEMA_VERSION = 22;

if (current === STORE_SCHEMA_VERSION) return;
if (current !== 0 && (current < 20 || current > STORE_SCHEMA_VERSION)) {
  throw new Error(`Unsupported store schema version ${current}; expected ${STORE_SCHEMA_VERSION}`);
}

BEGIN;
if (current === 0) {
  createTargetTables();                 // 全新库直接建 22
} else {
  let version = current;
  if (version === 20) { migrateStoreSchema20(); version = 21; }
  if (version === 21) { migrateStoreSchema21(); version = 22; }
  if (version !== STORE_SCHEMA_VERSION) {
    throw new Error(`Unsupported store schema version ${current}`);
  }
}
PRAGMA user_version = 22;
COMMIT;
```

```mermaid
flowchart LR
    V0[空库 v0] -->|createTargetTables| V22[v22]
    V20[v20] -->|migrateStoreSchema20| V21[v21]
    V21 -->|migrateStoreSchema21<br/>建翻译两表与索引| V22
    V22 -->|已是目标版本| V22
```

`migrateStoreSchema21()` 只做幂等的 `CREATE TABLE IF NOT EXISTS` 和索引创建；相同的 DDL 也要放进 `createTargetTables()`，并把索引加入 `ensureIndexes()`，保证每次打开都能补齐。

### 测试

- 全新空库 → 版本 22，两张表存在。
- v20 → v22，两张表存在，`annotations.status` 列存在。
- v21 → v22，两张表存在。
- v22 直接打开不重复迁移。
- v19、v23 抛错。
- 两个 category 的主库各自迁移，互不影响。

`docs/sqlite-storage-layout.zh-CN.md` 中“已有主库必须是 schema version 20”的说明同步改为 22。

## 分块与对齐

### 可翻译内容

| section 类型 | 处理 |
| --- | --- |
| `heading` | 不计入预算；每个 scope 的第一个 part 附一个译文标题块 |
| `paragraph`、`blockquote` | 计入预算，完整翻译 |
| `list` | 计入预算，保留一层嵌套 |
| `table` | 计入预算，逐 cell 翻译；表格不可拆 |
| `figure` | 只翻译 caption/alt |
| `code` | 不翻译，并强制 flush 当前 part |

### 图片与媒体

图片不复制进译文块，源图片永远留在原位置；译文块只放翻译后的图注或 alt 文本。`blocks-v1` 没有 image 块，避免译文重复下载图片、放大 payload 或破坏离线包。

- `figure` 有 caption 时，译文块里生成一个 `cap` 块；只有 alt 时，把 alt 当作图注翻译。
- 图片没有 caption/alt、或整个 figure 只有图片时，不产生译文 part，避免空块。
- 段落里的行内图片在序列化时替换为 `[图片]` 占位；parse 时同时丢弃该占位和任何图片 Markdown，不在译文块里显示图片或 `[图片]` 文本，也不允许译文引用新的图片。
- 图片内嵌的文字不翻译。那需要 OCR 加图片编辑，v1 明确不做。
- 同一 figure 有多张图时，按顺序翻译各自 caption；图片本身不重复。
- 图片资源、URL、离线包和缓存都不受影响；翻译只增加文本行。

### 切块规则

默认参数：

| 参数 | 默认值 | 说明 |
| --- | ---: | --- |
| `PART_CHARS` | 2200 | 每个译文单元的目标源字符数 |
| `MAX_PART_SECTIONS` | 8 | 一个单元最多覆盖多少个源 section |
| `MIN_PART_CHARS` | 300 | 尾块小于该值时合并到前一块 |
| `OVERSIZE_SPLIT_FACTOR` | 1.8 | 单 section 超过 `PART_CHARS × 1.8` 时按句切分 |

算法：

1. 线性扫描 `document.sections`。遇到 heading 时结束当前 part，并把该 heading 设为新的 `scope_section_id`。
2. 只统计当前 heading 自己的正文，不把子节内容重复计入。
3. 追加可翻译 section；累计字符达到 `PART_CHARS`、section 数达到 `MAX_PART_SECTIONS`、或下一个 section 是 code/heading 时 flush。
4. 单个 section 超过 `PART_CHARS × 1.8` 时，按句末标点切分成多个 part，共享同一个锚点。
5. 尾块不足 `MIN_PART_CHARS` 且同 scope 有前一块时合并，不跨 heading、不跨 code。
6. 第一个 heading 之前的导语作为独立 scope，`scope_section_id = NULL`，锚点为导语最后一个 section。
7. scope 内没有可翻译正文时不产生 part，避免空标题生成空译文。
8. `source_hash = sha256(part 的精确源文本 + scope heading path)`；它比 `section_id` 更精确，用于判断单个 part 是否可以复用。
9. `plan_hash = sha256(有序 part 的 {part_index, source_hash, section_ids, start_index, end_index})`。任一源 section 内容变化都会改变 `section_id`，进而改变 `source_hash` 和 `plan_hash`。

### 块数示例

| 源文本 | 译文块数 |
| --- | ---: |
| 1000 字符的小节 | 1 |
| 8000 字符的一章 | 约 4 |
| 40k 字符、5 个 heading 的文章 | 约 18-20 |
| 代码块 | 0 |

### 插入锚点

每个 part 记录 `start_section_id`、`end_section_id` 和 `start/end_section_index`。Reader 在 `end_section_id` 对应的最后一个源块之后插入译文块；同一锚点有多个 part 时按 `part_index` 升序排列。不能让客户端自行推断 heading scope：HTML、Markdown、EPUB 三种 parser 的 heading 结构并不一致。

### 语言过滤

- `target_lang` 归一化为小写，例如 `zh-cn`。
- 如果 `document.meta.language` 已经等于目标语言且不是 `force`，返回 `already_target_language`，不创建任务。
- 混合语言文档逐 section 计算文字比例：目标为中文时，汉字占比超过阈值且没有假名的 section 跳过，避免重复翻译中文段落。
- 日文含大量汉字，不能只按汉字比例判断；检测到假名时按日文处理，仍作为非中文翻译。
- v1 以 `meta.language` 为主；缺失时用脚本比例做保守判断，并在响应中记录 `source_lang`。

## 生成链路（本地模型遗留，v0.2 不再暴露）

```mermaid
sequenceDiagram
    participant R as Reader
    participant S as Server
    participant P as Planner
    participant T as TranslationTask
    participant L as ChatProvider
    participant D as SQLite

    R->>S: POST /api/items/:itemId/translations
    S->>P: plan(document, target_lang)
    P-->>S: parts + plan_hash
    S->>D: upsert translations + pending parts
    S->>T: start(parts)
    S-->>R: TranslationTaskState
    loop 每个 pending part
        T->>D: status = running
        T->>L: chat(system, user, temperature, maxTokens)
        L-->>T: text + finish_reason + usage
        T->>T: validate + parse
        T->>D: status = done/failed + content
    end
    R->>S: GET /api/translation-tasks/:taskId 每 3 秒
    S-->>R: 进度与当前 part
    R->>S: GET /api/items/:itemId/translations
    S-->>R: bundle + ETag
    R->>R: applyTranslations 增量插入
```

### 步骤

1. **Planner**：纯函数，产出 `TranslationPlan`；不调用模型，不写库。
2. **Serialize**：完整序列化当前 part 的源内容。与摘要的 serializer 不同，这里不能截断 code、table 或 figure。
3. **Prompt**：系统提示要求逐段对应、保留代码/行内代码/非图片 URL/公式、不输出 HTML 和标题；源语言和标题路径只作为系统上下文，用户提示只携带 `<source>` 包裹的源文本。图片不输出，源图保留在原位置。
4. **Provider**：统一调用 `ChatProvider.chat()`；翻译温度默认 0.2，`maxTokens = clamp(ceil(sourceChars * 0.7), 512, 4096)`。
5. **Validate**：校验非空、长度比、目标语言字符占比、占位符集合和 `finish_reason`。
6. **Parse**：把模型输出解析成 `blocks-v1`；先剥离模型回显的 prompt 分隔符、元数据和水平线，再保留空行作为段落边界；表格列数不一致时降级为纯文本段落，不整块失败。已存译文在读取时也走同一层清洗。
7. **Persist**：每完成一个 part 立即写入 `translation_parts`，不攒批；进程重启只丢任务内存态，已完成 part 可复用。
8. **Counters**：`completed_count`、`failed_count` 由 parts 聚合，避免计数漂移。

### 校验规则

- 长度比（去掉 URL、公式、code span 后）在 0.15-0.80 之间。
- 目标为中文时，CJK 字符占比至少 0.35。
- 源文中的 `$...$`、`$$...$$`、`\(...\)`、`\[...\]`、反引号 code span、非图片 URL 必须全部出现在译文中，数量一致；图片链接不参与校验。
- 译文与源文归一化后完全相同，视为漏译。
- `finish_reason` 为 `length` 或 `max_tokens`，视为截断。
- 失败最多重试 2 次；第二次温度降到 0.2，并在 prompt 中强调不要省略段落；仍失败则写 `error`，不静默 `done`。
- 表格列数、行数与源表不一致时，降级为纯文本块，并记录 `degraded` 诊断。

### 任务语义

- 独立 `TranslationTaskManager`，键为 `${doc_id}|${target_lang}`。
- 同一 `(doc_id, target_lang)` 已有 running 任务时，取消旧任务并返回 `replaced`；不同目标语言可以并行。
- `force=true` 时跳过缓存过滤；否则跳过 `status=done` 且 `source_hash`、`model`、`prompt_version` 与当前计划一致的 part。
- 任务结束：无失败为 `done`，有失败为 `partial`，全部失败为 `failed`。
- `pause` 只置状态，当前请求跑完后停止；`cancel` abort 当前请求，当前 part 回 `pending`。
- 任务状态只在内存，不落盘；恢复由新的 POST 触发，不加服务器定时器。

### 并发

- 本地翻译任务使用进程内 `Semaphore` 控制模型调用，默认并发数为 1。
- 云端 API 可以调高到 2-4，但必须由配置显式开启。
- 翻译内部按 part 串行，避免本地 Ollama 单槽排队和超时。

## 模型 Provider 中间层

### 接口

```ts
interface ChatProvider {
  readonly name: string;
  readonly model: string;
  chat(request: {
    system: string;
    user: string;
    temperature?: number;
    maxTokens?: number;
    json?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    text: string;
    model: string;
    finishReason?: "stop" | "length" | "content_filter" | "error" | string;
    usage?: { inputTokens?: number; outputTokens?: number };
  }>;
  listModels?(): Promise<string[]>;
}

```

### 适配器

| 适配器 | 说明 |
| --- | --- |
| `OllamaProvider` | 默认；走 Ollama 的 OpenAI-compatible `/v1/chat/completions`，保留 `options.num_ctx` |
| `OpenAiCompatibleProvider` | `baseUrl + apiKey + model` 可配；覆盖 OpenAI、DeepSeek、OpenRouter、vLLM、LM Studio 等 |
| `AnthropicProvider` | 走 `/v1/messages`，`x-api-key` + `anthropic-version`；可选 |
| `FakeProvider` | 测试用，返回固定文本/JSON 和可控的 `finish_reason` |

### 配置

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KNOWLEDGE_AI_ENABLED` | `false` | 本地模型总开关；v0.2 起不再控制翻译读写路由 |
| `KNOWLEDGE_AI_PROVIDER` | `ollama` | `ollama`、`openai-compatible`、`anthropic` |
| `KNOWLEDGE_AI_BASE_URL` | `http://127.0.0.1:11434` | Provider 地址 |
| `KNOWLEDGE_AI_API_KEY` | 空 | 只存在服务端环境变量 |
| `KNOWLEDGE_AI_MODEL` | `qwen2.5:7b` | 默认 chat 模型 |
| `KNOWLEDGE_AI_TIMEOUT_MS` | `120000` | 单次请求超时 |
| `KNOWLEDGE_AI_TEMPERATURE` | `0.2` | 翻译默认温度 |
| `KNOWLEDGE_AI_CONCURRENCY` | `1` | 全局模型并发 |
| `KNOWLEDGE_AI_ALLOW_REMOTE` | `false` | 非 localhost 地址必须显式开启 |
| `KNOWLEDGE_TRANSLATION_ENABLED` | `true` | 译文存储/读取/MCP 写入开关，独立于 AI |
| `KNOWLEDGE_TRANSLATION_TARGET_LANG` | `zh-CN` | 默认目标语言 |
| `KNOWLEDGE_TRANSLATION_MODEL` | 空 | 仅本地模型任务使用；v0.2 不再暴露入口 |
| `KNOWLEDGE_TRANSLATION_PART_CHARS` | `2200` | 每个译文单元的源字符数 |
| `KNOWLEDGE_TRANSLATION_MAX_PART_SECTIONS` | `8` | 每单元最多 section 数 |
| `KNOWLEDGE_TRANSLATION_CONCURRENCY` | `1` | 翻译内部并发 |
| `KNOWLEDGE_TRANSLATION_PROMPT_VERSION` | `tr-v2` | 本地模型缓存键；外部 Agent 写入使用 `external-v1` |

`KNOWLEDGE_AI_OLLAMA_*` 保留为兼容别名。Reader 读取外部 Agent 写入的译文。本地模型配置供内部翻译任务使用。

### 隐私与安全

- 默认只连 localhost。`KNOWLEDGE_AI_PROVIDER` 指向远端地址时，必须设置 `KNOWLEDGE_AI_ALLOW_REMOTE=true`，否则启动时报错。
- README 和 options 页面明确说明：使用远端 Provider 时，文档内容会发送到外部服务。
- API key 只存在服务端，不进入扩展、不进入日志、不进入响应。
- Provider 错误统一映射：`provider_unavailable`、`model_not_found`、`rate_limited`、`context_length_exceeded`、`truncated`、`invalid_response`。
- `429`、`5xx` 按指数退避重试；翻译任务按 part 记录失败，不把失败当成功。

### 健康检查

`GET /api/health` 增加：

```json
{
  "ai": {
    "enabled": true,
    "provider": "ollama",
    "model": "qwen2.5:7b",
    "remote": false
  },
  "translation": {
    "enabled": true,
    "defaultTargetLang": "zh-CN",
    "model": "external",
    "partChars": 2200,
    "concurrency": 1
  }
}
```

`translation.enabled` 只表示译文存储可用；Reader 不再有翻译按钮，也不会根据该值显示入口。

## HTTP API

所有端点复用现有 Bearer token 与 category 选择（`?category=` 或 body `category`，缺省 `default`）。译文端点只受 `KNOWLEDGE_TRANSLATION_ENABLED` 控制，与 `KNOWLEDGE_AI_ENABLED` 无关。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/items/:itemId/translations?target_lang=zh-CN` | 读取 item 当前文档的翻译 bundle |
| `GET` | `/api/documents/:docId/translations?target_lang=zh-CN` | 按文档读取 |
| `GET` | `/api/items/:itemId/translations/summary` | 列出该文档已有的目标语言 |
| `GET` | `/api/documents/:docId/translations/summary` | 同上，按文档 |
| `GET` | `/api/items/:itemId/translation-source` | 读取翻译源文，支持分块 |
| `GET` | `/api/documents/:docId/translation-source` | 同上，按文档 |
| `PUT` | `/api/items/:itemId/translations/units` | 写入/更新译文 unit |
| `PUT` | `/api/documents/:docId/translations/units` | 同上，按文档 |
| `DELETE` | `/api/items/:itemId/translations/units` | 按 part/section 删除译文 unit |
| `DELETE` | `/api/documents/:docId/translations/units` | 同上，按文档 |
| `DELETE` | `/api/items/:itemId/translations` | 删除整个目标语言译文 |
| `DELETE` | `/api/documents/:docId/translations` | 同上，按文档 |

旧的 `POST /translations` 和 `/api/translation-tasks/*` 在 v0.2 中不再注册。

### PUT units

```json
{
  "target_lang": "zh-CN",
  "replace": false,
  "model": "codex",
  "units": [
    {
      "section_ids": ["s-..."],
      "markdown": "## 标题\n\n译文……"
    }
  ]
}
```

- `section_ids` 必须存在且可翻译；同一 unit 内必须连续，跨 unit 不得重叠。
- 服务端解析 Markdown、写入 `translation_parts`，`origin=human`、`status=done`。
- `replace=false` 只覆盖请求涉及的 section；`replace=true` 清空后重写。
- 返回完整 `TranslationBundleResponse`；`missingSectionIds` 表示尚未覆盖的可翻译 section。

### Source query

`GET .../translation-source` 支持：

| 参数 | 默认值 | 说明 |
| --- | ---: | --- |
| `target_lang` | `zh-CN` | 目标语言 |
| `max_chars` | `80000` | 单次返回的最大源字符数，范围 1000-200000 |
| `cursor` | 0 | 从该 section index 继续 |
| `section_ids` | 空 | 逗号分隔，只返回指定 section |
| `context_chars` | `2000` | 分块时附带的上一块上下文长度，最大 10000 |

### Bundle

```json
{
  "schemaVersion": 1,
  "itemId": "url:sha256:...",
  "docId": "...",
  "targetLang": "zh-cn",
  "translation": null,
  "parts": [],
  "missingSectionIds": ["s-..."],
  "plan": { "unitCount": 18, "stale": false, "reason": null }
}
```

每个 part 增加 `sourceChars`，供 Reader 按字数分组。ETag 只由译文内容、状态和 plan 计算；条件请求命中返回 304。

## Reader 交互

### 入口与展示

- Reader 头部不显示翻译按钮、目标语言下拉或任务状态条。
- 打开 Reader 时，按扩展设置里的 `translationTargetLang`（默认 `zh-CN`）读取 bundle；有译文就自动插入，没有就保持纯原文。
- 优先使用 IndexedDB 缓存和 ETag；刷新页面时后台校验一次，不轮询。
- 译文块的折叠状态仍保存在 localStorage，按分组 key 记录。

### 界面草图

```text
Reader
Why Rerank Matters
source · 12 min · 2026-12-01
                  [Library ▾] [Items] [导出 Markdown] [Reparse]
─────────────────────────────────────────────────────────────────────────────
Outline                │  Article content                         │ Annotations
▸ Introduction         │  H2 Why rerank?                          │
▸ Why rerank?          │  A reranker takes the top-k candidates…  │
▸ Implementation       │  The pipeline has three stages…          │
                       │                                          │
                       │  ┌────────────────────────────────────┐  │
                       │  │ 中文翻译                  [收起 ⌃]  │  │
                       │  │ 为什么需要重排？                    │  │
                       │  │ 重排器接收召回阶段的前 k 个候选……   │  │
                       │  │                                      │  │
                       │  │ 这条流水线分为三个阶段……           │  │
                       │  └────────────────────────────────────┘  │
```

### 智能分组

Reader 不再按 part 原样逐个渲染，而是把相邻的单 section part 按源字数合并：

1. 只取 `status=done/stale` 且带内容的 part，按 `startSectionIndex` 排序。
2. 多 section 的 part 作为原子块，前后立即 flush。
3. 相邻单 section part 累加；当前组超过 2200 源字符、超过 8 个 section、索引断档或 heading scope 变化时 flush。
4. 单 section 自身超过 2200 字符时单独成块。
5. 每组锚定在最后一个 part 的 `endSectionId` 之后，渲染一个 `.section-translation`。
6. 组内 blocks 按 part 顺序拼接；失败 part 直接忽略，不再显示重试占位。

heading scope 变化必须切组：短文档的标题和正文共享同一个 `scopeSectionId`，切换标题时开启新组，译文才能贴在对应标题段落之后，而不是把整篇短译文堆到文末。

这样短 section 不会产生大量碎片译文，长 section 仍然贴在原文附近。旧的 AI 多 section part 兼容为原子块。

### 内联块

```html
<section class="section-translation" lang="zh-CN"
         data-translation-id="..."
         data-translation-part="0"
         data-anchor-section-id="s-..."
         data-section-id="<scope_section_id>">
  <header class="section-translation-header">
    <span class="section-translation-label">中文翻译</span>
    <button class="section-translation-toggle" type="button" aria-expanded="true">收起</button>
  </header>
  <div class="section-translation-body">...</div>
</section>
```

- 插入位置：`end_section_id` 对应源块之后；同一锚点按 `part_index` 升序。
- 译文内部不生成 `h1`-`h3`、不带 DOM id、不带新的 `data-section-id` 语义；`data-section-id` 只用于让阅读进度落在所属 heading。
- 译文块不参与 Outline、AI Summary 标题选择、批注选区和高亮。
- 每块可折叠；折叠状态存本地偏好，不写服务端。

### 排除逻辑

以下路径必须过滤 `.section-translation`：

- `applyHighlightOverlays()` 的 `[data-section-id]` 查询。
- `mouseup` 选区与 `click` 的 `closest('[data-section-id]')`。
- 标题选择器 `h1/h2/h3`（该路径属于 AI Summary，摘要下线后随功能删除，但翻译块本身永远不产出 heading 元素）。
- 阅读进度：`sectionIdAtReadingLine()` 落在译文时返回所属 heading，不能返回 `null`。

否则会出现“在译文上创建无法回匹配的批注”“目录混入译文标题”“阅读进度写错 section”。

### 标注与 section_id

译文不是 annotation，也不进入 annotations 表。源文档的 highlight、note、todo 仍然只引用源 section 的 `section_id`；译文块只读，不创建标注、不参与 annotation 计数，也不出现在 annotations 索引页。

标注路径的排除规则：

- `applyHighlightOverlays()` 查询 `[data-section-id="${anno.section_id}"]` 后，必须过滤 `element.closest(".section-translation")`。否则译文里出现与源文相同的文本时，可能被错误包上高亮。
- `mouseup` 选区落到译文块时直接 `removeAnnotationToolbar()` 并返回，不显示标注工具条。
- `click` 命中译文块时跳过 Outline 同步和标注编辑，避免把译文当作源 section。
- `buildSectionElementIndex()` 和 `collectSectionIds()` 可以包含译文锚点，用于 Outline 和阅读进度；但标注匹配不能复用这两个索引，必须走上面的显式排除。
- 未来如果允许给译文做标注，应新增 `translation_part_id` 和独立的匹配路径，不要复用 `section_id`。

`section_id` 的归属：

| 对象 | 标识 | 说明 |
| --- | --- | --- |
| 源 section | `section_id` | `s-<sha256 前 10 位>`；内容变化 id 就变；重复内容追加 `-1` 后缀 |
| 翻译计划 | `translation_id` | 一个 `(doc_id, target_lang)` 一行 |
| 翻译单元 | `part_id` + `part_index` | 只存在于 `translation_parts`，不写入 `document.sections` |
| 译文 DOM | `data-translation-id` / `data-translation-part` | 用于幂等插入、折叠和重试定位 |
| 插入锚点 | `data-anchor-section-id` | 本单元最后一个源 section 的 `end_section_id` |
| 进度锚点 | `data-section-id` | 所属 heading 的 `scope_section_id`；导语用 `start_section_id`，只服务 Outline/进度，不服务标注 |

实现约束：

- 不为译文调用 `assignDeterministicSectionIds()`，也不把译文写进 `document.sections`。译文块是 Reader 的 DOM 装饰，不是文档 section。
- 插入位置：在 `end_section_id` 对应的最后一个源 DOM 块之后；legacy section 没有 id 时用 `data-section-index`。同一锚点多个 part 按 `part_index` 升序。
- 每次 `renderDocument()` 都会 `replaceChildren()`，所以 `applyTranslations()` 必须在渲染后重新插入，并按 `data-translation-id` 去重。
- reparse 后 `section_id` 会变；迁移按 `source_hash`，不按 `section_id`。缺失锚点的 part 不渲染，避免挂错位置。
- 阅读进度落在译文块时返回所属 heading；重新打开会回到该 heading，而不是精确的译文块。v1 接受这个粒度。

### 进度与失败

- 复用现有进度条样式，显示 `completed + skipped + failed / total` 和当前 heading。
- 轮询期间每隔一次拉取翻译 bundle，把已完成的 part 增量插入，做到边生成边看。
- 失败 part 不渲染半截正文；在锚点处显示轻量占位“这段翻译失败 · 重试”，顶部同时汇总“x 段失败 · 重试失败段”。
- `stale` 在每块 header 显示“源文已更新，需重新翻译”。
- 离线：显示缓存译文和“Offline · 已缓存译文”；无缓存时只显示原文，按钮禁用。

### 样式与无障碍

- `.section-translation` 与正文同宽，左侧 3px 强调边框，浅色/深色两套变量。
- header 使用 `aria-expanded` / `aria-controls`；wrapper 带 `lang="zh-CN"`。
- 译文正文沿用 Reader 现有段落、列表、表格、公式和代码 inline 渲染，不引入 `innerHTML`。

## 缓存、同步与检索

### 服务端缓存与失效

- `GET translations` 独立 ETag，只对 `part_id`、`part_index`、`source_hash`、`status`、`content`、`plan_hash` 等业务字段做哈希，不把时间戳纳入。
- 复用 `done` part 的条件：`source_hash`、`target_lang`、`model`、`prompt_version` 四者完全一致。
- `plan.stale` 在 GET 时实时计算：用当前文档跑 planner，比较 `plan_hash`；不一致时返回 `stale=true`，不自动删除旧译文。
- 删除文档、清空 store、删除派生数据时同步删除翻译行。
- reparse 产生新 `doc_id` 后，按新计划重新计算 part，使用 `source_hash` 迁移可复用的内容；不匹配的删除或标 `stale`，避免挂错位置。

### 客户端缓存

- `reader-cache.ts` 的 `DATABASE_VERSION` 从 1 升到 2，新增 `translations` store。
- key 包含 `profile|serverUrl|category|itemId|targetLang`；记录 `docId`、`etag`、`bundle`、`cachedAt`、`lastAccessedAt`。
- LRU 上限 10 篇，单条上限 4 MB；读写全部 `try/catch`，IndexedDB 不可用时静默降级。
- 轮询中间态不写缓存，只在任务 `done` 或 `partial` 后写入。
- 接口返回的 `docId` 与缓存不一致时丢弃缓存。

### 同步、离线包与检索

- 翻译表在 category 主库，随 category 隔离。
- 现有同步方向是远端→本地；新增独立的 `GET /api/sync/items/:itemId/translations` 拉取接口，按 `source_hash` 和 `updated_at` 合并。本地生成的译文不上行，文档要写清楚。
- 不进入离线 package（`document.json`、`markdown.md`、`assets`、`outline.json` 保持不变），生成译文不触发客户端重新下载。
- 不进入 Markdown 导出，不进入全文检索和 embedding；后续如果要做译文搜索，需要单独扩展搜索分片 schema。
- 数据量估算：40k 英文字符约 10-13k 中文字符，30-45 KB/篇；4 万篇约 1.2-1.8 GB。需要 retention、单篇删除和库体积监控。

## AI 摘要下线

### 分支策略

- 从当前含摘要实现的提交创建 `feat/ai-summary`，保留代码快照，不继续开发。
- 从 `master` 创建 `feat/reader-translation`，在该分支下线标题摘要生成功能并实现翻译。

### 删除范围

| 删除 | 保留 |
| --- | --- |
| `apps/knowledge-ingest-server/src/ai-annotation/` 中的摘要生成、prompt、strategy、task；`ollama.ts` 的通用 chat 逻辑先迁到 Provider 层 | `packages/knowledge-schema/src/annotation.ts` 的 `summary` 类型和 `SummaryAnnotation`，标为 legacy 只读 |
| `server.ts` 的 `/api/*/ai-annotations` 和 `/api/tasks/*` 路由 | `annotations` 表的 `ai_model`、`summary_level` 列，不删列 |
| `packages/knowledge-schema/src/ai.ts` 及其导出 | 现有 `annotations` 表中的 summary 行仍可解析、导出 |
| Reader 的 AI Summary 按钮、对话框、轮询、`applySummaryIndicators`、弹层、CSS、`createItemAITask` 等客户端代码 | `KNOWLEDGE_AI_ENABLED`、`make dev-ai`、`setup-ai`，继续给翻译使用 |
| 只服务于摘要标题勾选的 `heading-cascade` 代码和测试 | annotations 索引页可以继续只读展示历史 summary，或加“隐藏 legacy summary”开关 |

关键点：不要从 `AnnotationType` 删除 `summary`。否则旧数据会导致 `AnnotationSchema.parse` 失败，`annotations/<docId>.json` 可能被重置，用户历史摘要丢失。正确做法是停止生成、保留解析，并标注 deprecated。

如果希望彻底清理，另做 dry-run 脚本：把 `type=summary` 转成 `note`（保留内容）或删除；先出报告，再执行，不在删除功能时顺手删数据。

## 失败与恢复（本地模型遗留）

| 场景 | 行为 | 恢复 |
| --- | --- | --- |
| Provider 不可达/模型缺失 | POST 前做健康检查，返回 503，不创建任务 | 启动 Ollama 或修正 API 配置后重试 |
| AI 开关关闭 | 路由不注册，返回 404；health 标记 `ai.enabled=false` | `make dev-ai` 或设置 `KNOWLEDGE_AI_ENABLED=true` |
| 单 part 超时 | 该 part `failed`，任务继续，最终 `partial` | 重试失败段，或重新 POST（跳过已完成） |
| 输出被 max_tokens 截断 | `finish_reason=length` 判定截断；重试时切半或提高上限 | 自动重试 1 次，仍失败标 `failed` |
| 公式/URL/占位符丢失 | 校验集合不一致，不写入脏译文 | 降低温度重试 1 次，仍失败标 `failed` |
| 输出语言比例异常 | 长度比或 CJK 占比越界，判定漏译/照抄 | 重试，仍失败提示人工 |
| 表格解析失败 | 降级为纯文本段落，不渲染半张表 | 记录 `degraded`，必要时重试 |
| 服务重启 | 内存任务丢失，已完成 part 仍在库里 | 用户/Agent 再次 POST，跳过已完成 part |
| 用户取消 | abort 当前请求，当前 part 回 `pending` | 重新 POST 继续 |
| 暂停 | 当前请求跑完后停止 | resume 端点恢复 |
| 同一文档并发任务 | 按 `(doc_id, target_lang)` 取消旧任务并返回 `replaced` | 自动 |
| 源文档 reparse | 按新计划迁移 `source_hash` 相同的 part，其余删除或标 stale | 自动；必要时重译 |
| section 内容变化 | `section_id` 和 `plan_hash` 变化，旧译文 `stale` | 重新生成 |
| legacy section 无 id | planner 用 `idx:<index>` 合成键并记录索引 | Reader 按索引兜底 |
| 目标语言等于源语言 | 返回 `already_target_language`，不创建任务 | 可用 `force` 覆盖 |
| 混合语言/日文 | 逐 section 判断汉字与假名；按 `meta.language` 优先 | 自动；必要时 `force` |
| IndexedDB 升级被阻塞 | 捕获后降级为无缓存，不阻塞阅读 | 关闭其他标签页后恢复 |
| 迁移失败 | 抛 `Unsupported store schema version`，不自动降级 | 按迁移链升级；先跑迁移测试 |
| 译文参与批注/Outline | 三处查询显式排除 `.section-translation` | 单测 + e2e 覆盖 |
| 大 payload | 独立 ETag、客户端 304；单篇约 60 KB | 超长书后续按 scope 分段拉取 |

## 测试与验收

### 单元测试

- Source：全文一次返回、section 边界分块、`nextCursor`、`contextBefore`、`sectionIds` 过滤、超长 section 不截断、代码/目标语言 section 跳过。
- Parse/清洗：prompt 分隔符、元数据、水平线、空行段落、图片和 HTML 清理。
- Store：v22 建表/迁移、`origin=human` 更新、删除、reparse 迁移、计数聚合。
- Reader layout：短 section 合并、长 section 独占、gap flush、多 section 原子块、失败 part 忽略。
- MCP tools：工具清单、item/doc 路径、source 查询参数、save body、delete 选择器。

### 集成测试

- AI 关闭时译文路由仍注册；translation 关闭时 404。
- GET 空 bundle 的 `missingSectionIds`；source 全文/分块；PUT 写入后 bundle、summary、ETag/304。
- 人工 part 可以被后续 MCP 更新；DELETE units 删除指定 section，DELETE 删除整个目标语言。
- 非法 `target_lang` 的 PUT/DELETE 返回 400，且默认语言译文不受影响。
- category 作用域隔离；health 中 `ai` 与 `translation` 独立。

### Reader 测试

- 自动渲染已有译文，不出现翻译按钮、语言下拉和状态条。
- 分组锚点/顺序正确；组内多个段落有间距；跨 heading scope 时切组，译文贴在对应标题段落之后；折叠状态持久化。
- 译文与源文同词时，选区/高亮/批注仍只作用于原文。
- IndexedDB 缓存兼容旧 bundle（缺 `sourceChars` 时忽略缓存重新拉取）。

### 验收基线

- 普通文章一次 `get_knowledge_translation_source` 拿到全文；大文档按 section 分块且带上下文。
- Agent 保存 3 个相邻短 section 后，Reader 只出现一个合并译文块；长 section 单独成块。
- 在译文上无法创建批注/高亮；Outline 和阅读进度不受影响。
- 仅生成译文不改变 bootstrap ETag；reparse 后旧译文标 stale 或安全迁移。
- 按 `AGENTS.md` 执行 `make check`、`make test`、`make rebuild`。

## 实施顺序与工作量（v0.2）

| 阶段 | 内容 |
| --- | --- |
| 1 | 译文路由与 AI 解耦；新增 source、summary、units API |
| 2 | `saveUnits`/`deleteUnits` 与人工 part 更新语义 |
| 3 | MCP 五个翻译工具与客户端方法 |
| 4 | Reader 删除按钮/语言选择/状态条，改为自动展示 |
| 5 | Reader 按 section 字数分组 |
| 6 | 文档、测试、`make check/test/rebuild` |

## 待确认项

1. 目标语言目前由扩展 Options 的 `translationTargetLang` 固定，Reader 不提供切换；如需多语言并列展示，需要再设计 UI。
2. 译文读写使用 Markdown 输入，服务端解析为 `blocks-v1`；是否需要支持 Agent 直接提交 blocks JSON，待实际使用后再定。
3. 本地模型翻译代码暂时保留但不再暴露，后续可单独清理 `task.ts`、`prompt.ts`、`validate.ts` 和 `ai/provider/*`。

## 参考

- `docs/semantic-search.zh-CN.md`
- `docs/sqlite-storage-layout.zh-CN.md`
- `docs/reader-weak-network.zh-CN.md`
- `apps/knowledge-ingest-server/src/store.ts`
- `apps/knowledge-ingest-server/src/server.ts`
- `apps/knowledge-ingest-server/src/ai-translation/`
- `apps/knowledge-ingest-server/src/embeddings/`
- `apps/knowledge-web-clipper/src/reader.ts`
- `apps/knowledge-web-clipper/src/reader-renderer.ts`
- `apps/knowledge-web-clipper/src/reader-cache.ts`
- `packages/knowledge-schema/src/document.ts`
- `packages/knowledge-schema/src/annotation.ts`
