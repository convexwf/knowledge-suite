# Suite 变更订阅机制设计

## 文档信息

| 项目 | 内容 |
| --- | --- |
| 文档标题 | Suite 变更订阅机制设计 |
| 文档版本 | v1.0 |
| 创建日期 | 2026-12-13 |
| 更新日期 | 2026-12-14 |
| 文档作者 | Codex |
| 文档类型 | 技术设计与本地验收记录 |
| 参考资料 | [Reader 翻译功能设计](reader-translation.zh-CN.md) · [Reader 弱网缓存](reader-weak-network.zh-CN.md) · [分类存储布局](sqlite-storage-layout.zh-CN.md) · [公网接入链路](vps-main-tunnel.zh-CN.md) |

## 目录

- [订阅什么](#订阅什么)
- [如何建立和取消订阅](#如何建立和取消订阅)
- [写入后通知谁](#写入后通知谁)
- [首次连接与断线恢复](#首次连接与断线恢复)
- [插件如何应用变更](#插件如何应用变更)
- [验收与上线](#验收与上线)

## 订阅什么

读者打开一本书后，另一个客户端可能把选区的 Todo 转成 Note，也可能通过 MCP 写入这本书的第一段译文。Suite 在写入提交后通知已打开的页面。Reader 在原位置更新选区标记、侧栏或译文。[服务端读写接口](../apps/knowledge-ingest-server/src/server.ts) · [阅读页](../apps/knowledge-web-clipper/src/reader.ts) · [外部 Agent 翻译工作流](reader-translation.zh-CN.md)

页面在当前服务器和分类上建立一条 SSE（Server-Sent Events）连接，声明要接收的主题。Reader 在同一条连接上订阅 `annotations` 和 `translations`。两个主题共用活动文档 ID，只有译文按扩展设置里的 `translationTargetLang` 进一步筛选。标注总览只订阅 `annotations`。

| 页面与主题 | 订阅范围 | 收到通知后的读取 |
| --- | --- | --- |
| 阅读页 · 标注 | 当前分类和活动 `docId` | 按 `itemId` 获取这一篇文档的标注，更新选区标记和侧栏 |
| 阅读页 · 译文 | 同一分类、同一 `docId` 和配置的目标语言 | 条件读取该语言的译文，按原文 section 重新排版。即使首屏译文为空也建立订阅 |
| 标注总览 · 标注 | 当前分类下的全部文档 | 更新文档列表和计数。变更涉及选中的文档时，再读取右侧详情 |

事件只说明哪个范围的数据已经变化。标注正文和译文内容都由现有读取接口返回。同一文档连续写入多个 section 时，Reader 可以合并多次译文通知。

## 如何建立和取消订阅

客户端向 `GET /api/events` 发起订阅，同一请求可重复传入 `topic`，订阅随 HTTP 响应流关闭而结束。以下是阅读页的请求。标注总览使用 `GET /api/events?topic=annotations&category=default`。[服务端订阅](../apps/knowledge-ingest-server/src/change-events.ts) · [插件订阅客户端](../apps/knowledge-web-clipper/src/change-subscription.ts)

```http
GET /api/events?topic=annotations&topic=translations&category=default&docId=doc-42&target_lang=zh-CN HTTP/1.1
Accept: text/event-stream
Authorization: Bearer <token>
```

- **参数与权限。** 至少指定一个主题，支持 `annotations` 和 `translations`，同名主题去重。`category` 默认为 `default`。申请译文主题时同时提供活动 `docId` 和 `target_lang`。服务端校验已注册分类、非空文档 ID（传入时）和语言标签，沿用译文 API 的语言规范化规则，例如 `zh-CN` 记为 `zh-cn`。插件用带 Bearer 请求头的 `fetch` 读取流，鉴权失败返回 `401`，无效参数或未知主题返回 `400`。[语言标签规则](../packages/knowledge-schema/src/translation.ts)
- **订阅就绪。** 服务端登记全部可用主题后，立即写入首帧 `ready` 并刷新响应流。`topics` 列出实际登记的主题。服务端关闭译文功能时，混合请求仍登记标注并返回 `topics: ["annotations"]`。若请求的主题全部被关闭，返回 `409 topic_disabled`。成功响应使用 `Content-Type: text/event-stream`、`Cache-Control: no-store, no-transform` 和 `X-Accel-Buffering: no`。
- **取消与切换。** 页面关闭、挂起或切换服务器、分类、文档、目标语言时，插件用 `AbortController` 结束旧订阅。服务端在连接关闭时注销该连接的全部主题并清理心跳，进程关闭时结束所有流。新范围通过新的 GET 建立，客户端丢弃旧连接迟到的事件和读取结果。

一条 Reader 连接可以依次收到以下三帧。空行分隔帧。

```text
event: ready
data: {"topics":["annotations","translations"],"category":"default","docId":"doc-42","targetLang":"zh-cn"}

event: annotations.changed
data: {"category":"default","docId":"doc-42"}

event: translations.changed
data: {"category":"default","docId":"doc-42","targetLang":"zh-cn"}

```

`ready` 在整类订阅中返回 `docId: null`，只在登记了译文主题时返回 `targetLang`。服务端先匹配主题和分类，再匹配文档。普通译文事件还必须匹配目标语言，标注事件与语言无关。重解析或维护操作需要扩大通知范围时，用 `docId: null` 表示该分类的全部文档，用 `targetLang: null` 表示受影响文档的全部语言。

## 写入后通知谁

按实际写入的分类库和文档 ID 生成通知。标注在存储层完成提交后发布，覆盖按 `docId` 写入的 Skill、按 `itemId` 写入的插件和调用 `importAnnotation` 的同步任务。[标注存储](../apps/knowledge-ingest-server/src/store.ts) · [分类存储](../apps/knowledge-ingest-server/src/category-store.ts) · [同步导入](../apps/knowledge-ingest-server/src/sync/runner.ts)

外部 Agent 调用 `save_knowledge_translation` 或 `delete_knowledge_translation`，最终与 HTTP 请求共用译文服务的 `saveUnits`、`deleteUnits`、`deleteTranslation`。在这三个写入入口发布，每次操作对同一文档和语言最多发一条事件。同一文档和语言的并发写入依次合并，后一次写入可以读取前一次提交的段落。现有保存流程分步更新译文主记录、各段内容和汇总状态，正常发布点在最后一次写入完成、新内容已可读之后。若中途失败但部分改动已提交，也对该范围发一次通知以便回读。完全回滚、拒绝写入或删除未命中且数据无变化时跳过发布。[MCP 翻译工具](../apps/knowledge-mcp-server/src/translation-tools.ts) · [译文服务](../apps/knowledge-ingest-server/src/ai-translation/service.ts)

| 已提交的变化 | 主题和接收范围 |
| --- | --- |
| 新增、改正文、Todo 转 Note、删除或清空文档标注 | `annotations.changed` 发给该分类的标注总览和订阅该文档标注的阅读页 |
| 首次写入译文、改写已有 section、批量合并或整份替换 | `translations.changed` 发给订阅该文档及目标语言的页面。同一请求写入多段只发一次 |
| 删除部分 section、最后一段或整个目标语言的译文 | 使用删除前确定的 `docId` 与 `targetLang` 发 `translations.changed`，订阅者据此重读剩余内容或空结果 |
| 重解析切换条目的活动 `docId` | 切换及迁移完成后，两个主题各自通知旧、新文档。译文事件携带 `targetLang: null`。原本没有标注或译文的页面也能按稳定的 `itemId` 重新定位 |
| 删除条目或清空分类 | 两个主题分别通知原 `docId` 或整个分类（`docId: null`）。译文事件覆盖该范围所有语言（`targetLang: null`） |

首版按一个 Suite 服务进程承接写入和订阅来设计，活跃连接保存在进程内。发送只遍历同一主题和分类的订阅，再匹配文档。慢连接出现持续背压时关闭该连接，让客户端重连补读，写入请求可以及时返回。若部署使用多个独立进程，须先让提交事件到达所有持有订阅的进程，再执行相同的范围匹配。

## 首次连接与断线恢复

顺序是**先登记订阅，再读取快照**。页面可以先显示缓存或首屏数据。每次收到 `ready`，包括休眠、断网或服务重启后的重连，都要逐一补读已登记的主题。两个主题可以并行读取，之后只刷新发生变化的那一个。

```mermaid
sequenceDiagram
    participant P as 插件阅读页
    participant S as Suite 服务
    participant W as 写入方
    P->>S: 一条连接订阅文档标注与中文译文
    S-->>P: ready，两个主题均已登记
    P->>S: 分别读取标注与中文译文
    S-->>P: 返回标注快照和空译文
    W->>S: 通过 MCP 写入第一批中文译文
    S-->>P: 提交后发送 translations.changed
    P->>S: 携带已有 ETag 读取中文译文
    S-->>P: 返回最新译文与新 ETag
    W->>S: 将 Todo 转为 Note
    S-->>P: 提交后发送 annotations.changed
    P->>S: 读取该文档的标注
    S-->>P: 返回同一选区的 Note
```

- **批量与并发。** 标注按分类与文档、译文再按目标语言分别合并通知。第一条通知开启 80 毫秒的合并窗口，窗口到期即读。每个主题的同一范围最多有一个在途读取。如果读取期间又收到通知，完成后再补读一次。失败时保留当前显示和待刷新标记，退避重试。译文回读期间，标注事件仍可单独刷新。
- **断线判定。** 服务端每 20 秒发送一帧 SSE 心跳注释。客户端握手采用配置档的请求超时，就绪后连续 40 秒没有收到数据就结束旧流。从 1 秒开始退避重连，加入随机延迟，最长等候 30 秒。页面恢复或网络可用时可立即重试。
- **版本兼容。** 订阅端点返回 `404` 时沿用普通 HTTP 加载，页面恢复可见时复查标注和已启用的译文。鉴权或参数错误待配置修正后再连，主题被关闭时以服务端启用的能力为准。

## 插件如何应用变更

**阅读页的标注。** 用 `GET /api/items/:itemId/annotations` 补读，对照返回的 `doc_id`。文档仍相同时，只更新标注标记、类型计数和侧栏，保留滚动位置、筛选及编辑草稿。若同一条标注已被远端修改或删除，编辑框会保留草稿并提示读者核对。修改或删除已有标注时，插件用打开时的 `updated_at` 发送 `If-Match`。即使事件还在途中，服务端也会以 `412 annotation_conflict` 拒绝过期写入。若任一主题回读时发现活动文档已切换，重新加载该条目的 bootstrap，用新的 `docId` 重建整条订阅。已移除的文档释放旧订阅。[阅读页](../apps/knowledge-web-clipper/src/reader.ts)

把最新标注写入当前配置档、服务器、分类和条目对应的 IndexedDB 快照，并清除该快照原有的整份 bootstrap ETag，下次打开时重新验证。首屏读取和事件触发的读取共用递增请求序号。应用结果前核对订阅范围和序号，防止迟到的首屏结果将界面或缓存里的 Note 还原成 Todo。[Reader 缓存](../apps/knowledge-web-clipper/src/reader-cache.ts)

**阅读页的译文。** Reader 使用设置中的目标语言（默认 `zh-CN`），取得活动 `docId` 后即可订阅该语言，即使第一段还未写入。收到匹配的事件时，调用已有的 `GET /api/items/:itemId/translations?target_lang=zh-CN`。持有该范围的快照及 ETag 时发送 `If-None-Match: <etag>`，首次读取直接取完整结果。回读期间保留正在显示的译文及其 ETag。应用任一响应前，先核对连接、活动文档、目标语言和译文请求序号。[译文读取逻辑](../apps/knowledge-web-clipper/src/reader.ts) · [译文缓存键](../apps/knowledge-web-clipper/src/reader-cache.ts)

| 回读结果 | Reader 行为 |
| --- | --- |
| `304` | 继续使用现有译文和排版 |
| `200`，含译文 | 更新该语言的缓存与 ETag。复用现有 section 分组排版，以可见原文 section 及其屏幕偏移保持阅读位置，保留标注草稿和仍存在的分组折叠状态。[译文分组](../apps/knowledge-web-clipper/src/translation-layout.ts) |
| `200`，译文为空 | 移除该语言的旧译文块，以空结果和新 ETag 替换旧缓存，继续订阅后续写入。删除最后一段和删除整种语言都走这条路径 |

**标注总览。** 用 `GET /api/annotations` 刷新当前分类的文档索引。收到 `ready` 或整类变更时，同时重读选中文档的详情。选中文档仍在索引中就保留选择和类型筛选，最后一条标注被删除则清空旧详情。若当前筛选为 Todo，转成 Note 的那一条会从列表消失，类型计数同步更新。

列表进入总览、总览打开 Reader、返回列表时，页面链接都携带当前分类。订阅和快照读取使用同一配置档与分类。[列表入口](../apps/knowledge-web-clipper/src/items.ts) · [标注总览](../apps/knowledge-web-clipper/src/annotations.ts) · [API 客户端](../apps/knowledge-web-clipper/src/api-client.ts)

**前台同步提示。** 阅读页和标注总览应用真实变更后，在底部中央显示约 3 秒的提示。相邻更新合并，同一条标注按 ID 计一次，例如「5 条 Todo 已转为 Note」。译文按实际变动的翻译单元计数，总览中未选中文档的索引变化显示「标注总览已更新」。首次加载、内容相同的重连和本页写入的回声均静默。后台标签照常同步，切回时无需补看旧提示。遇到保存结果、错误或带「撤销」的操作提示时，同步消息合并等待。两种主题都使用不透明的提示底色。[提示逻辑](../apps/knowledge-web-clipper/src/page-feedback.ts) · [变更文案](../apps/knowledge-web-clipper/src/sync-changes.ts)

## 验收与上线

本地验证使用临时资料库、独立 HTTP 写入端和加载构建产物的 Chromium。运行 `make check`、`make test`、`make rebuild` 检查分支并重建本地服务。运行 `make build-server` 后，用 `node scripts/e2e-subscriptions.mjs` 复验阅读页与总览。[服务端回归测试](../apps/knowledge-ingest-server/src/change-events.test.ts) · [订阅客户端测试](../apps/knowledge-web-clipper/tests/change-subscription.test.ts) · [浏览器端到端验证](../scripts/e2e-subscriptions.mjs)

| 场景 | 验收结果 |
| --- | --- |
| 同时打开一本书的阅读页和标注总览，另一个客户端原地把 Todo 转为 Note | 两页自动显示最新内容。原标注 ID 和选区一致，总数相同，Todo 减一、Note 加一。只改 Note 正文也能触发刷新 |
| 打开一本尚无中文译文的书，Agent 首次写入两段译文，随后只改其中一段正文 | 单次批量写入发一条译文通知，Reader 自动显示两段。第二次写入后可读到改写的内容，标注总览收到零条译文通知 |
| 同一文档同时写入中文、日文译文，再删除中文的部分 section、最后一段或整个语言 | 中文 Reader 只为中文写入回读。删除后显示剩余译文或纯原文，重新打开离线快照也能看到已同步的删除结果 |
| 连续多次保存译文，期间修改标注，再断线、修改译文并重连 | 连续译文通知合并回读，标注独立更新。重连时两个主题分别校验，译文已改动时返回新内容与新 ETag，重复通知可返回 `304` |
| 在 `bot` 中修改一本书的标注，同时观察同分类另一本文档和 `default` 总览 | 只有该书和 `bot` 总览收到通知。切换配置档后，迟到的旧响应被丢弃 |
| 在快照读取期间连续修改，再断网并从其他客户端删除一条，随后恢复 | 读取期间的事件触发一次补读。重连后的列表与服务端一致，已删除的标注消失，阅读位置和未提交草稿可继续使用 |
| 关闭页面、重启服务，并测试未授权订阅和回滚写入 | 关闭后活跃连接数回落，重启后重新订阅成功。未授权请求返回 `401`，回滚产生零条变更通知 |
| 服务端关闭译文功能，Reader 请求两个主题 | `ready` 只列出 `annotations`，Todo 转 Note 后阅读页仍自动更新 |

本地服务和扩展已验证。cloud3 公网链路待部署后验收，发布顺序为服务端、浏览器插件。上线前确认写入和连接落在预期的服务进程，并通过 cloud3 的真实公网入口观察 `ready`、空闲心跳和写入后的事件逐帧到达。Nginx 的订阅路径应关闭响应缓冲，代理读取超时应长于心跳周期。[公网入口与隧道](vps-main-tunnel.zh-CN.md)
