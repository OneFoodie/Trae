# Loom 输入与 AI 调用能力：现状检查、外部经验与设计规划

> 日期：2026-12-16  
> 状态：全部批次 F-01~F-22（含 I-06）已完成，并通过完整测试、前端与桥接构建验证  
> 范围：输入框与块协议（`apps/desktop/src/ComposerEditor.tsx`、`App.tsx`）、任务调用链（`apps/desktop/server`）、模型网关与运行时（`packages/gateway`、`packages/runtime`、`packages/tools`）

---

## 0. 界面 Demo 已完成范围（记录）

当前桌面端界面初步 Demo 已完成并已通过实际窗口测试：

- 本地账号注册/登录、退出登录、30 天会话与服务端强制鉴权
- 启动时选择工程目录（最近目录、浏览目录、手动输入路径），无默认 sample-repo
- 资源管理器、文件树、打开/编辑/保存、变更记录、搜索、Git 状态与 diff、会话历史、终端、输出/问题面板
- 输入框文件 / Skill / MCP 行内块、`/` 与 `@` 下拉、气泡内块展示
- 整体界面风格（6 套主题 + 自定义强调色），终端随主题切换
- 顶部菜单栏、右键菜单、快捷键、应用内输入/确认弹窗、访问权限说明面板
- 无边框标题栏：左上标题与目录切换，右上窗口控制按钮；拖拽、双击最大化/还原、界面即时刷新
- 系统资源管理器打开、终端面板、登录/选目录页与主界面视觉统一

> 本文档开始针对「输入」与「AI 功能调用」两条主线进行问题盘点、外部经验采集和开发规划。

---

## 1. 现有问题检查

### 1.1 输入侧（ComposerEditor + App 发送链路）

| 编号 | 严重度 | 问题 | 证据/位置 | 影响 |
|---|---|---|---|---|
| I-01 | 高 | 发送失败或请求异常时输入内容丢失 | `App.tsx` `send()` 在请求前已执行 `setPrompt('')` 与 `composerRef.clear()`（约 L2012）；失败仅 `setNotice` | 配置错误、网络失败、409/500 时用户需重写提示词 |
| I-02 | 高 | 未发送草稿不持久化，切换会话/工作区直接清空 | `applySessionState` 中 `setPrompt('')` + `clear()`（L1343） | 切换会话、刷新、重启后草稿丢失 |
| I-03 | 中 | 运行期间输入框被整体禁用 | `ComposerEditor disabled={busy}`；无消息排队/预输入能力 | 长任务执行时无法继续整理下一条需求，只能等待或停止 |
| I-04 | 高 | 块协议基于纯文本标记，无转义，粘贴内容可伪造块 | `serializeEditor` 输出 `@path` / `[skill:name]` / `[mcp:name]`；`domain/blocks.ts` 全局正则解析原始提示词 | 粘贴含 `[skill:...]` 的文本会被当作块装载；块值与普通文本边界模糊 |
| I-05 | 中 | 文件块未进入结构化消息记录 | `parseUserBlocks` 只返回 `skill` / `mcp`；文件块仅序列化为 `@path` 纯文本 | 消息列表无法还原文件块 chip，只能看到文本，前后端块语义不一致 |
| I-06 | 高 | Skill 名称规则前后不一致，非 ASCII 名称可用但不可读 | `block-sources.ts` `listSkills` 接受 frontmatter `name`（可含中文），`readSkill` 只允许 `^[A-Za-z0-9._-]+$`；`blocks.ts` 标记正则同样仅 ASCII | 存在中文名称 Skill 时会出现在下拉中，但选择后注入失败或标记被拆散 |
| I-07 | 中 | 文件候选受树深度/数量限制，且仅 `includes` 匹配 | `App.tsx` `filePaths` 取树前 500 个文件、树默认深度 4；`ComposerEditor` 过滤为简单包含匹配，未选时只显示 6 个 | 大型工程深层文件无法通过 `/`、`@` 选择；无模糊排序、无最近使用、无 `#符号` 补全（解析器却支持 `#符号`） |
| I-08 | 中 | contenteditable 块编辑器缺少稳定的撤销/光标/删除策略 | `deleteBeforeCaret` 兜底会 `root.textContent = ...` 清空全部块；插入块直接操作 DOM，与浏览器原生 undo 栈冲突 | 复杂编辑或撤销时可能丢失块/光标跳转；跨浏览器行为不一致 |
| I-09 | 低 | 仅纯文本粘贴，图片/截图直接丢弃；无附件体系 | `handlePaste` 只读 `text/plain` | 无法粘贴截图、日志文件、附件说明；后续多模态能力无入口 |
| I-10 | 低 | `@` 引用解析失败静默跳过；路径含空格无法通过触发识别 | `prompt-reference-resolver.ts` 捕获异常后静默继续；`TRIGGER_RE` 遇到空白结束 | 用户写了无效 `@file` 没有任何提示；含空格路径无法作为块插入 |

### 1.2 AI 调用、任务执行与工具链

| 编号 | 严重度 | 问题 | 证据/位置 | 影响 |
|---|---|---|---|---|
| A-01 | 高 | 任务请求同步阻塞，缺异步任务模型 | `task-routes.ts` `POST /api/task` 直接 `await ctx.startTask(...)` 后才返回；`startTask` 内部 `await runTask` 直至整轮结束 | 长任务占用 HTTP 请求；客户端刷新/断连不能自然取消；代理或超时策略容易造成前端与后端状态不一致 |
| A-02 | 高 | SSE 断线自动重连会重复回放事件 | `App.tsx` L1783 以固定 `sinceSeq` 建立 EventSource，未使用 SSE `id/lastEventId`；前端收到事件直接追加 | 网络抖动重连后卡片重复、消息重复显示；流式输出串乱 |
| A-03 | 高 | 设置热更新不完整，多处仍需重启 | `server.ts` L231 将 `effectiveSettings` 固化为启动常量，`SettingsService` 回调只更新 `currentAccessMode`（L232-239）；Provider、MCP、embedding/rerank、终端 shell 等仍使用启动值（MCP 约 L516） | 用户修改模型/MCP 后界面显示已保存，但实际运行仍走旧配置；仅智能体与访问模式实时生效 |
| A-04 | 高 | HTTP 429/5xx 不重试；流式中断不恢复 | `fetchWithRetry` 只重试 fetch 抛出的瞬时网络错误；`openai.ts` 在收到非 2xx 响应后直接抛 `模型请求失败`；流式读取中断也没有续传/降级 | 限流、网关 5xx、长连接中断直接失败；只有配置了 fallback provider 的 Router 才会切换 |
| A-05 | 中 | 工具参数 JSON 错误被归因为“模型离线” | `assembleToolCalls` 中参数非法 JSON 抛错；`agent-runtime.ts` L540-557 将任何 `infer` 异常统一标记为 `MODEL_UNAVAILABLE`、`offline: true` | 模型只是输出格式错误，却被判为不可用，提示误导且丢失“把错误反馈给模型重试”的恢复机会 |
| A-06 | 高 | MCP 选择与健康状态脱节，MCP 配置不热更新 | `mcp.selected` 仅判断配置列表中存在名称即 `ok: true`；运行时 `mcpManager.connect()` 失败仅 `console.error`（`agent-runtime.ts` L346-349）；运行时 mcpServers 来自启动配置 | 用户选择 MCP 块后模型看不到工具；MCP 失败在界面无提示；改 MCP 配置必须重启 |
| A-07 | 中 | 停止任务不能立即打断审批等待 | 工具执行中 `await host.approval(...)` 未传取消信号；审批 Promise 最长等待 120 秒（`server.ts` pendingApprovals 超时逻辑） | 任务卡在审批时点击停止可能仍长时间挂起 |
| A-08 | 中 | 工具结果/失败缺少统一结构化错误 | 工具失败多为 `{ok:false, summary}`，没有统一 `code/retryable/suggested_action/context` 字段 | 模型只能看到自然语言摘要，容易盲目重试或编造替代结论；UI 也无法按类型展示恢复建议 |
| A-09 | 中 | 审批默认与高风险模式保护不足 | manual/auto/full 已实现并持久化；auto 依赖 summary/审核 Key，缺失时回退人工；full 可一键开启后全局免审批 | full 模式缺少二次确认与风险提示；auto 审核异常/超时回退策略需明确产品文案与审计 |
| A-10 | 中 | 长会话前端滚动与卡片计算性能风险 | `App.tsx` L1880 每次事件变化执行 `scrollIntoView({ behavior: 'smooth' })`；L1883 `deriveCards(events)` 全量重算 | token 流高频输出时频繁布局与全量遍历，长会话易卡顿、页面抖动 |
| A-11 | 中 | 技能/引用注入缺少统一预算与截断可见性 | `composePromptWithBlocks` 将 Skill 正文原样拼入提示词；`prompt-reference-resolver` 有 6000 字符/400 行/80 文件上限但静默截断；目录引用仅文件路径列表 | 大 Skill 可能一次性挤占上下文；用户不知道引用被截断；模型可能基于缺失内容妄断 |
| A-12 | 中 | 上下文压缩/摘要缺少强约束模板与关键事实保留验证 | 运行时支持 summarizer/compactAtRatio，但未约束摘要必须保留任务目标、已改文件、命令、失败原因、待验证项 | 长任务压缩后容易丢关键约束，重复劳动或改错文件 |
| A-13 | 中 | 会话/任务并发模型单一 | 服务端 `busy` 为全局标志，任务运行期间不能切换会话/工作区、不能并行其它任务 | 多会话并行、后台任务、任务队列能力受限 |
| A-14 | 低 | 联网搜索/抓取配置仅环境变量，设置界面无入口 | `web-search.ts` 读取 `LOOM_WEB_SEARCH_ENDPOINT`、`LOOM_FETCH_ALLOWLIST`；设置面板未暴露 | 普通用户无法发现和配置联网能力，也无法按会话开关 |
| A-15 | 低 | OpenAI 兼容消息转换未回传推理字段 | `toOpenAiMessage` 仅发送 `content/tool_calls`，不携带历史 `reasoning_content`；部分推理模型在工具调用多轮对话中可能要求回传 | DeepSeek/推理类模型可能出现工具调用第二轮报错（需按厂商验证） |

### 1.3 已有优势（保持并复用）

- 输入框已处理中文 IME 组合输入（`isComposing` / `composingRef`），不会在拼音确认阶段误发送
- 工具参数 JSON 修复、文本工具调用兜底解析、工具 schema 校验、工具输出外置 artifact
- 任务停滞检测、配额控制、检查点与恢复、审计日志、治理报告
- 审批门、策略评估、敏感文件拦截、命令白名单、沙箱档位
- SSE 事件全量落盘，具备回放与审计基础

---

## 2. 外部经验：自制 Agent 常见问题采集

### 2.1 工具设计与长轨迹失控

- 工具抽象层设计不精确会导致错误调用，迭代型 Agent 会把一次错误调用放大到后续多轮，且 30~40 轮轨迹很难定位错误决策点（Demystifying LLM-Based Software Engineering Agents）。
- 缺少决策规划约束时，Agent 容易在巨大动作空间里盲目探索；自我纠错能力有限，会把错误/无关信息继续带入后续推理。
- **启示**：工具 schema 要少而精、输出结构化；必须提供轨迹可视化、轮次/预算上限、停滞检测与可中断恢复。

### 2.2 工具失败与重试是常态

- 每个工具调用应有超时，整轮任务应有预算；瞬态错误应在工具/客户端代码内重试，遵守 `Retry-After`，限制次数，而不是让模型自己猜何时重试（Microsoft Dev Proxy）。
- MCP 生态强调两层错误模型：协议错误自动处理；业务工具错误通过结构化 `{isError, code, message, retryable, suggested_action, context}` 注入上下文，避免模型盲目重试或编造结果；写操作需要幂等键（Bridging Protocol and Production）。
- 函数调用参数 schema 必须有 `required`、严格校验；长耗时工具应返回状态并轮询，避免运行过期（Microsoft Foundry）。
- **启示**：Loom 需要统一工具错误协议、超时/预算、幂等与故障注入测试；当前工具失败信息过于自由文本。

### 2.3 上下文膨胀、压缩与提示缓存

- 上下文不是历史：应使用滚动窗口、观察结果裁剪/掩码、定期压缩；压缩必然破坏缓存前缀，应尽量少做并保留关键状态（Claude best practices、Prefix-Preserving Context Compaction、上下文优化实践）。
- 长任务中“简单总结一下”效果差；按时间线记录“做了什么、改了什么文件、跑过什么命令、结果、失败原因、下一步”更利于续接（KISS Sorcar）。
- **启示**：Skill/文件引用/工具输出必须按预算注入；压缩摘要采用固定结构化模板，并保留代码片段/文件清单/命令记录。

### 2.4 Agent 失败模式与安全漂移

- 常见失败模式包括：任务规格不清（underspecification）、模型能力不足、harness 处理不佳（上下文/采样/状态）；需要把失败轨迹转为测试与 harness 改进（ClayBuddy、NVIDIA NeMo）。
- 存在安全漂移（Safety Drift）与操作性幻觉（Operational Hallucination）：模型文本上同意规则，但后续工具调用逐步违反约束；或陷入重复工具调用活锁（Operational Hallucination and Safety Drift in AI Agents）。
- 电脑/编码 Agent 还面临技能投毒（skill poisoning）、Prompt Injection、记忆投毒、意图漂移、分阶段命令链攻击（Autonomous AI Agents in Computer Security）。
- **启示**：不能只靠系统提示词约束安全；需要工具白名单/最小暴露、技能与仓库内容来源标记、记忆写入审批、命令链与网络访问策略、循环检测及人工审批点。

### 2.5 可观测、评测与治理

- 企业 Agent 应该“可治理、可观测”：身份/策略网关、运行循环、知识状态、信任控制、治理贯穿（AWS Governed Observable Loop）。
- 需要 trace 驱动评测、故障注入（工具超时、429/503、空结果、错误格式）和回放验证，而不是只测 happy path（Microsoft Dev Proxy、NeMo Compass）。
- **启示**：Loom 已有事件日志/审计/evals 基础，下一步应把输入失败、SSE 断连、工具失败、审批中断、限流纳入自动化回归。

### 2.6 成本、模型路由与能力边界

- 多模型路由（便宜模型探索、强模型修改/评审）、显式预算与步数/成本上限，是长任务可持续的关键（KISS Sorcar）。
- 不同厂商工具 schema、推理字段、流式 usage 统计存在差异，需要能力探测与适配层（OpenAI/Anthropic/推理模型）。
- **启示**：Loom 可保留 fallback Router 思路，但需要重试策略、按角色/智能体选模型、用量与费用可视化，以及模型能力差异测试。

---

## 3. 具体需要的功能与复杂度评估

> 复杂度定义：**简单** = 局部改动、1~2 个模块；**中等** = 跨前后端或涉及状态机/协议改造；**复杂** = 涉及运行时架构、并发、存储或多模态能力。

### 3.1 P0 · 输入侧（先解决用户直接感知问题）

| 编号 | 功能 | 具体描述 | 复杂度 |
|---|---|---|---|
| F-01 | 草稿持久化与失败恢复 | 按会话/工作区保存未发送草稿；发送前保留快照，失败/409/网络异常自动恢复输入并提示；切换会话不丢草稿 | 简单 |
| F-02 | 块协议升级为结构化协议 | 前后端统一使用结构化 `blocks`（file/skill/mcp + 文本段）或带转义标记；持久化 file 块 chip；兼容旧会话回放；修复中文 Skill 名称 | 中等 |
| F-03 | 输入增强与忙碌队列 | 运行中允许继续输入并可“排队发送”；补充 `/clear`、`/compact`、`/retry` 等快捷命令；自定义输入撤销栈或稳定原生撤销；粘贴失败/图片降级提示 | 中等 |
| F-04 | 补全体验升级 | 文件候选基于索引/全量树与模糊匹配+最近使用；支持 `#符号` 补全；`@` 引用不存在/被截断时给出明确提示；支持含空格路径的安全插入 | 中等 |
| F-05 | 输入区状态反馈 | 草稿 token 估算、引用/技能加载状态（加载中/缺失/字符数）、MCP 是否可用提示 | 简单 |

### 3.2 P0 · AI 调用与任务执行可靠性

| 编号 | 功能 | 具体描述 | 复杂度 |
|---|---|---|---|
| F-06 | 异步任务模型与取消链路 | `POST /api/task` 立即返回 `taskId`（202），任务在服务端异步执行；SSE 推送阶段事件；停止/切换会话/断连可取消或保留后台任务；审批等待响应取消信号 | 中等偏复杂 |
| F-07 | SSE 事件去重与重连 | SSE 增加 `id: seq` 与心跳；前端用 `lastEventId` 重连并按 `seq` 去重；事件顺序校验 | 中等 |
| F-08 | 模型调用错误分类与重试 | 区分网络/超时/限流 429/服务端 5xx/鉴权 401/参数 400/内容策略/工具参数错误；对 429/5xx 支持 `Retry-After` 与指数退避（有上限）；错误信息回到会话卡片并可重试；不把参数错误误报为离线 | 中等 |
| F-09 | 设置热更新 | 模型 Provider、MCP、embedding/rerank、终端 shell 保存后按安全策略重建（有任务运行时延后或提示）；无需重启 | 中等 |
| F-10 | MCP 健康检查与状态 | 配置变更后重连/探活；显示每个 MCP 服务器状态（连接中/已连接/失败原因/工具数）；`mcp.selected` 以真实可用为准；MCP 调用超时与错误透出 | 中等 |
| F-11 | 工具调用健壮性 | 每个工具超时、整轮工具调用预算；统一结构化错误（code/retryable/suggested_action）；写操作幂等/冲突检测；工具参数 JSON 失败回传给模型重试而非判模型离线 | 中等 |

### 3.3 P1 · 上下文、渲染与体验

| 编号 | 功能 | 具体描述 | 复杂度 |
|---|---|---|---|
| F-12 | 上下文预算与可见性 | Skill 正文/引用文件按预算截断并在 UI 显示“已截断/省略”；目录引用可按需读取；上下文占用分项可视化（已有预算事件基础上增强） | 简单~中等 |
| F-13 | 结构化压缩摘要 | 摘要模板固定包含：任务目标、已完成项、修改文件、执行命令与结果、失败原因、待验证项、下一步；支持手动 `/compact` | 中等 |
| F-14 | 流式渲染与滚动优化 | 增量卡片投影避免全量 `deriveCards`；`scrollIntoView` 节流，用户上滚时暂停自动滚动；长会话事件分页/虚拟化 | 中等 |
| F-15 | 会话级操作 | 编辑并重发用户消息、重新生成上一条回复、会话分支/fork、失败回合一键重试 | 中等 |
| F-16 | 审批与安全增强 | full 模式开启二次确认；审批超时可配置；自动审批失败回退提示；技能/仓库内容来源标记与注入防护；敏感操作审计联动 | 中等 |
| F-17 | 会话/任务并发 | 支持多会话任务隔离运行或明确任务队列；任务列表与后台运行状态 | 复杂 |

### 3.4 P2 · 扩展能力

| 编号 | 功能 | 具体描述 | 复杂度 |
|---|---|---|---|
| F-18 | 图片/截图/附件输入 | 粘贴截图、上传附件、附件块与缩略图、按模型能力决定是否发送图片/文件摘要 | 复杂 |
| F-19 | Web Search / Fetch 设置 | 设置界面配置搜索端点、允许域名、开关与审批策略；调用结果摘要与引用 | 简单~中等 |
| F-20 | 按智能体/角色模型路由 | 每个智能体或任务阶段选择不同模型；动态切换模型（如 scout/reviewer/editor）；用量与费用统计 | 中等~复杂 |
| F-21 | 多代理编排增强 | 子代理类型/并发数/预算在 UI 可配置；结果汇总与冲突处理；子代理轨迹查看 | 中等~复杂 |
| F-22 | 评测与故障注入 | 工具失败/超时/429/断线/审批中断测试；会话 trace 回放评测；输入块协议单测 | 中等 |

---

## 4. 建议开发顺序

1. **第一批（低风险高收益，先做）**：F-01 草稿恢复、F-05 输入状态反馈、I-06 中文 Skill 修复、F-12 截断提示、F-14 流式滚动节流
2. **第二批（输入与协议主干）**：F-02 结构化块协议、F-04 补全升级、F-07 SSE 去重与重连、F-03 队列输入
3. **第三批（AI 调用可靠性）**：F-06 异步任务与取消、F-08 错误分类重试、F-11 工具超时/结构化错误、应用工具错误回传而非离线
4. **第四批（配置与 MCP 体验）**：F-09 设置热更新、F-10 MCP 健康检查、F-16 审批安全增强
5. **第五批（上下文与评测）**：F-13 结构化摘要、F-15 会话级操作、F-22 故障注入评测
6. **后续扩展**：F-18 多模态附件、F-20 多模型路由、F-21 多代理编排

---

## 5. 已确认决策（2026-12-16）

1. **任务并发**：支持同时运行（需把全局 `busy` 改为按会话隔离，并允许切换会话后后台任务继续）。
2. **输入块协议**：允许升级为结构化块协议，保留旧消息事件回放兼容。
3. **图片/截图**：纳入近期范围，作为独立能力批次设计（粘贴图片、附件上传、按模型能力发送）。
4. **模型重试**：按默认重试次数执行（`maxRetries = 2`，429/5xx 遵守 `Retry-After` 与退避，4xx 不重试），测试覆盖默认次数。
5. **MCP 热更新**：保存后下一条消息生效，不强制打断运行中的任务。
6. **Web Search**：要求开启（在设置中可配置/启停，并由策略审批约束出网）。
7. **Token 费用与配额**：引入 Token 用量、可配置费用估算与配额展示（超限提示/拒绝策略在实现时明确）。

> 实施进度记录（2026-12-16）：
> - 第一批基础修复已完成：草稿持久化与失败恢复、中文 Skill 名称、SSE `id`/`Last-Event-ID` 去重、聊天滚动优化、模型 HTTP 429/5xx 默认重试 2 次（遵守 `Retry-After`）。
> - 任务并发已完成：服务端按会话隔离运行时/运行状态/中断控制器，支持多会话并行任务与后台继续；运行中可新建/切换会话，删除/切换工作区会保护运行中的任务；审批/提问等待可被停止立即打断。
> - 结构化输入块协议已完成：共享 `shared/input-blocks.ts`（text/block 段 + file/skill/mcp/image 块），`POST /api/task` 支持 `segments`，正文中的伪造标记不再被解析；消息事件持久化文件块，旧文本标记协议保持兼容。
> - MCP 热更新已完成：保存设置后下一条消息重建/连接 MCP（不打断运行中任务），`mcp.selected` 与 `/api/blocks/mcp` 反映真实连接状态与工具数。
> - Web Search 已完成：默认开启 `web_search` 并进入常驻工具表；设置面板可开关、配置端点模板与出网白名单，关闭时工具彻底禁用；联网仍受审批约束。
> - Token 费用与配额已完成：设置面板可配置输入/输出单价（元/百万 tokens）与 Token/工具调用/时长配额；运行时按会话执行配额，超限终止并提示；输入区与预算详情展示会话用量、费用估算与配额百分比。
> - 图片/截图输入已完成：支持粘贴截图与选择图片上传（`POST /api/attachments`、`GET /api/attachments/:id`，8MB 限制、PNG/JPEG/WebP/GIF），消息记录图片块并展示缩略图；模型具备 vision 能力时以多模态发送（OpenAI `image_url` / Anthropic `image`），不支持时降级为文字说明。
> - 第一批/第二批剩余已完成：F-05 输入状态反馈（草稿 token 估算、文件/Skill/MCP/图片块与 `@引用` 实时校验提示）；F-12 截断提示（文件引用 400 行/6000 字符、目录 80 文件、Skill 12000 字符与总预算 30000 字符截断，发出 `context.notice` 卡片）；F-14 增量卡片投影（`CardProjector` 仅处理新增事件，不再全量重算 `deriveCards`）；F-04 补全升级（`/api/blocks/files` 全量文件 + 最近使用 + 模糊匹配、`/api/blocks/symbols` `#符号` 补全、含空格路径支持、缺失引用提示）；F-03 队列输入与快捷命令（运行中 Enter 入队并自动发送、队列面板移除、`/clear`、`/compact`、`/retry`）。
> - 第三批 F-06/F-08 已完成：`POST /api/task` 默认立即返回 202 + `taskId`（可选 `wait:true` 同步等待），支持 `/api/tasks` 任务列表、`/api/stop` 按会话停止、`/api/compact` 手动压缩、审批/提问等待可被停止打断；模型错误统一 `ModelRequestError`/`classifyModelError` 分类（网络/超时/限流/服务端/鉴权/参数/内容策略/工具参数/中止），工具参数 JSON 错误回传模型修正重试不再判离线，错误卡片带重试按钮。
> - 第三批 F-11 已完成：工具注册表强制 `timeoutMs` 超时（AbortSignal + 超时结果），统一结构化错误 `error { code, retryable, suggested_action, context }`（未知工具/参数非法/超时/执行异常/策略拒绝/审批拒绝/预算耗尽），工具结果 Observation 携带结构化错误回传模型；新增单轮工具调用总时长预算（默认 5 分钟，可配置）。
> - 第四批已完成：F-09 设置热更新（模型 Provider、摘要/审阅/审批、embedding/rerank 检索栈、终端 shell、MCP/Web 搜索/配额/并发参数保存后重建并热更新所有会话运行时，无需重启；运行中任务下一步生效）；F-10 MCP 健康检查（`state: idle/connecting/connected/failed`、保存后自动重连探活、`POST /api/mcp/probe` 手动探活、设置面板展示每个服务器状态/工具数/失败原因、连接单飞防竞态、`mcp.selected` 以真实连接为准、MCP 配置 `timeoutMs` 透传）；F-16 审批安全增强（开启完全访问二次确认、可配置审批等待超时 `approvalTimeoutMs`、`approval.fallback` 回退提示事件与卡片、技能内容不可信包裹来源标记）。
> - 第五批已完成：F-13 结构化摘要模板固定包含任务目标/已完成项/修改文件/执行命令与结果/失败原因/待验证项/下一步/事实/避免踩坑，并在合并时保留新字段；F-15 会话级操作（编辑并重发用户消息、重新生成上一条回复、失败回合重试、会话分支/fork 及按事件 seq 分支，前端消息/回复操作按钮与服务端事件流截断/重建）；F-22 故障注入与评测回归（工具超时/失败结构化错误、HTTP 503/429 重试、SSE `Last-Event-ID` 断线补发去重、审批等待中断、会话 trace 回放评测 `evaluateTraceReplay`/`replayTraceFile` 校验序号/工具配对/回合收敛并识别故障）。
> - 第六批已完成：F-18 非图片文本文件附件（图片/文本统一上传解析、扩展名白名单与 1MB 限制、二进制拒绝、附件块/缩略图展示、发送时读取正文以 `<attachment>` + untrusted 包裹注入、超长/总预算截断并产生 `context.notice`、粘贴与拖拽上传）；F-20 按智能体/角色模型路由（智能体可选模型覆盖、分类/Critic/子代理角色模型设置、任务按智能体动态切换 Provider、角色模型下发子代理、`user.message.model` 记录与按智能体/模型用量费用统计）；F-21 多代理编排增强（explorer/reviewer/editor/general 子代理类型与对应系统提示、并发信号量与单子代理步数预算可在设置面板配置、子代理 start/tool/finished 轨迹事件与卡片查看、多子代理结果汇总与同文件结论冲突检测）。
> - 测试验证：`npm run typecheck`、`npm test`（272 项，全部通过，1 项按环境跳过）、前端 `vite build`、桥接 bundle 构建均通过；新增 `F-11/F-09/F-10/F-16/F-13/F-15/F-22/F-18/F-20/F-21` 专项回归测试。
> - 收尾增强已完成（2026-12-16）：A-15 历史助手消息 `reasoning_content` 回传与运行时推理内容保留；`/api/events` SSE 定期心跳；F-14 长会话卡片窗口化加载（默认最近 80 张，可加载更早）；I-08 输入框自定义快照撤销/重做栈（Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z）；F-09 运行中任务设置热更新延后到回合结束（旧检索栈延迟释放）；F-21 冲突汇总注入主代理核对提示与 `resolution` 标记；F-18 超长文本附件按模型上下文能力生成首尾保留文件摘要；F-20 新增 `/api/model-capabilities` 能力探测接口与设置界面展示；F-22 新增 `evals/cases/fault-suite.json` 故障注入评测集；修复 `build-bridge-bundle` 生成内置 `workspace` 后 `verify:bridge` 通过。最终回归：typecheck 通过、278 项测试（277 通过 / 1 环境跳过）、前端/桥接/Tauri 构建与 DeepSeek 实网冒烟全部通过。

---

## 6. 外部参考来源

- [Demystifying LLM-Based Software Engineering Agents (ACM)](https://dl.acm.org/doi/pdf/10.1145/3715754)
- [Use NVIDIA NeMo to Turn Agent Failures into Tests and Harness Fixes](https://developer.nvidia.com/blog/use-nvidia-nemo-to-turn-agent-failures-into-tests-and-harness-fixes)
- [ClayBuddy: A Framework, Evaluation, & Mitigation of Coding Agent Failures](https://arxiv.org/pdf/2606.19380v4)
- [How to test what your AI agent does when its tools fail (Microsoft Dev Proxy)](https://learn.microsoft.com/en-ca/microsoft-cloud/dev/dev-proxy/concepts/test-ai-agent-tool-failures)
- [Bridging Protocol and Production: Design Patterns for Deploying AI Agents with Model Context Protocol](https://arxiv.org/pdf/2603.13417)
- [Use function calling with Microsoft Foundry agents](https://learn.microsoft.com/en-za/Azure/foundry/agents/how-to/tools/function-calling)
- [Operational Hallucination and Safety Drift in AI Agents](https://commons.clarku.edu/cgi/viewcontent.cgi?article=1020&context=sops_fac)
- [Autonomous AI Agents in Computer Security](http://www.thucsnet.com/wp-content/papers/2026_42_Xinhao.pdf)
- [Best practices for computer and browser use with Claude](https://claude.com/ko/blog/best-practices-for-computer-and-browser-use-with-claude?m=1)
- [Break Later or Never: Prefix-Preserving Context Compaction for Coding Agents](https://figshare.com/ndownloader/files/70682451)
- [Agent Skills for Context Engineering — Context Optimization](http://raw.githubusercontent.com/muratcankoylan/Agent-Skills-for-Context-Engineering/main/skills/context-optimization/SKILL.md)
- [KISS Sorcar: A Stupidly-Simple General-Purpose and Software Engineering AI Assistant](https://arxiv.org/pdf/2604.23822v2)
- [Inside an enterprise AI agent: A governed, observable loop architecture (AWS)](https://aws.amazon.com/blogs/architecture/inside-an-enterprise-ai-agent-a-governed-observable-loop-architecture/)
- [AgentFixer: From Failure Detection to Fix Recommendations in Agentic Systems](https://dl.acm.org/doi/10.1145/3786167.3788427)
- [Why My AI Agent Keeps Forgetting Things: Tokens, Context Windows and Compaction](https://rdjarbeng.com/documents/how-ai-agents-work-tokens-context-and-memory.pdf)
