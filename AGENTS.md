# AGENTS.md

VS Code 扩展「块引用解读工具」：解析 Tine / Logseq 笔记中的 `((uuid))` 块引用，
使编辑器与 AI 都能读到被引用块的完整内容，并复刻 Tine 的反链面板。
已上架扩展市场，发版全自动。

面向用户的功能说明、安装、配置与排查见 [README.md](README.md)。本文件只写
代码改动与发布所需的工作约定——那些读一遍仓库也看不出来的东西。

## 硬约束

**读路径只读，写路径只有一条。** AI 工具与所有渲染/查询路径都不修改笔记：
输出落到网页面板、虚拟文档、输出面板或工具返回值。

唯一允许写笔记的入口是用户主动执行的 **「块引用：复制当前块的引用 / 嵌入引用」**
（`src/vscode/blockIdService.ts`）：目标块没有 `id::` 时插入一行 `id::` 并保存文档，
然后复制引用。

AI 自由路径（`#blockMakeRef`、`#blockLink`）**只返回补丁文本**，由 AI 用自己的编辑工具
落盘。这不是为了保守，而是因为 **Copilot 的「接受 / 拒绝」栏只覆盖 AI 的编辑工具**：
工具私自写文件不会出现在那里，用户想撤销只能 Ctrl+Z 或查 git diff，事后根本分不清
哪次改动是 AI 干的。把落盘交给编辑工具，用户点一下「不接受」就能全撤。

不要在任何文档里写「全程只读，绝不修改任何笔记」这种绝对表述——它与上述命令冲突。
也不要为了「更快」把写盘搬进工具：省下的是几次工具往返，赔上的是用户的撤销能力。

用户的真实笔记库 `d:\扁舟听雨工作室\网文创作理论` 只作为验证对象，
不是项目代码，改动它等于破坏用户数据。冒烟测试只读不写。

**发版由用户指令触发。** 改完代码并通过验证就是本次任务的终点：汇报改动范围、
建议版本号、changelog 草稿，然后停下。用户在同一轮对话里明确要求发布后，才执行
打标签与推送。

**文件写入走 edit / create 工具。** PowerShell 的 `>`、`>>`、`Out-File` 会按本地
代码页落盘，中文注释变乱码。必须经 shell 读取文件时用
`[System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)`。

## 架构

两层，由一条约定隔开：**`src/core/` 中任何文件都不 import `vscode`**。

- `src/core/` 纯解析与渲染：块树、引用扫描、索引、**笔记目录**、**按行切片**、
  反链报告、HTML 生成、图谱探测、**文件枚举**、**变更队列**、**多图谱路径与路由**、**跨笔记标签/目录树/概念桥梁检索与渲染**。
- `src/vscode/` 适配层：工具、命令、悬停、行内渲染、反链徽章与面板、
  配置读取、文件系统适配、编辑器防抖、变更重放、图谱根探测、**多图谱注册表**。

约定带来的直接好处是 `src/test/` 能在 plain Node 下跑完全部测试，不需要启动
VS Code 宿主。往 core 里塞 `vscode` 依赖会一次性摧毁这个能力——需要宿主能力时，
把判断需要的信息作为参数传进来，而不是 import。

**`indexService.ts` 现只负责单个明确 `graphRoot` 的索引与维护，不再监听全局工作区/配置。**
它一度涨到 734 行（超过 600 行的红线），按职责拆开并升级为多图谱后，新增能力按下面归属判断：

| 关注点 | 去处 |
|---|---|
| 配置默认值 | `vscode/config.ts` |
| 文件系统读写 | `vscode/workspaceFs.ts` |
| 图谱根探测与合并去重 | `vscode/graphRootResolver.ts` |
| 多图谱路径、归属判定与同名消歧 | `core/multiGraph.ts` |
| 多图谱文件路由与选择器消歧 | `core/graphFileRouter.ts` |
| 多图谱编排、全局监听与串行化同步 | `vscode/graphRegistry.ts` |
| 跨笔记标签、目录树与概念桥梁检索（纯 core） | `core/pageTags.ts` + `core/outlineListTree.ts` + `core/tagLint.ts` + `core/noteSignals.ts` + `core/noteLinks.ts` + `core/mocIndex.ts` + `core/mocScoring.ts` + `core/noteSearchTypes.ts` + `core/noteSearchScoring.ts` + `core/noteSearchMoc.ts` + `core/noteSearch.ts` + `core/noteSearchRender.ts`（其中概念桥梁统一涵盖未建页 ≥1 引用、纯空/仅 `tags::` 占位页 ≥1 引用，以及有效正文 ≤150 字且被 ≥3 篇引用的短页，排除已登记 MOC 目录页） |
| 配置树读取与跨笔记检索工具适配 | `vscode/assistantFiles.ts` + `vscode/tools/tagListTool.ts` + `vscode/tools/noteFindTool.ts` |
| 重建期间的变更排队 | `core/pendingChanges.ts` + `vscode/indexReplay.ts` |
| 编辑器防抖与关闭回滚 | `vscode/documentDebouncer.ts` |
| 文件枚举规则 | `core/graphFiles.ts` |

**VS Code 版与 Antigravity 版（MCP）的多图谱实现有本质差异，不要照搬：**

- VS Code 版的 AI 工具与编辑器同进程，**不引入** `sharedWorkspaceRoots.ts`；
- `graphRootResolver.ts` 将显式配置（`graphRoots` + `graphRoot`）与 `workspaceFolders` 自动探测结果**合并去重**（不是显式覆盖自动探测），防止老用户在全局设置里留过 `graphRoot` 后新打开的工作区图谱被静默屏蔽；
- 同名图谱文件夹通过 `buildGraphDisplayNameMap` 自动附带父目录消歧（全路径仍同名时再附盘符前缀）；
- `selectGraphRoot()` 在有工作区时优先写入 `ConfigurationTarget.Workspace`，避免污染其他工作区。

**跨笔记检索（0.6.0）向 Antigravity（MCP 版）移植与复用清单：**

`src/core/` 新增的 12 个模块全部零 `vscode` 依赖，可直接整套搬运到 MCP 版：

| 分层 | 纯 core 文件 | 职责 |
|---|---|---|
| 标签与大纲解析 | `pageTags.ts` / `outlineListTree.ts` / `tagLint.ts` | 前言区 `tags::` 解析（全/半角逗号）、纯 `- ` 大纲与 `index::` 解析、双配置文件体检 |
| 图谱信号与概念桥 | `noteSignals.ts` / `noteLinks.ts` | 单文件 `WeakMap` 信号缓存（正文有效字数、出链、空占位/系统页判定）、三类概念桥梁汇总、`overrides` 合并去重 |
| 目录树索引与打分 | `mocIndex.ts` / `mocScoring.ts` | 白名单 MOC 结构化索引、`onStack` 防环递归（正文边 ∪ 树缩进子项边）、5 档分层打分与骨架生成 |
| 检索编排与渲染 | `noteSearchTypes.ts` / `noteSearchScoring.ts` / `noteSearchMoc.ts` / `noteSearch.ts` / `noteSearchRender.ts` | 7 种参数组合、`relatedTo` 6 信号排序、同区共现防霸榜、0 命中部分词兜底、预算截断文本渲染 |

MCP 宿主适配层只需补 3 件薄封装（对照 `vscode/assistantFiles.ts`、`vscode/tools/tagListTool.ts`、`vscode/tools/noteFindTool.ts`）：
1. 按 `graphRoot` 按需读取 `<graphRoot>/outline-assistant/{tag-tree,moc-tree}.md`（缺失返回 `undefined`，静默降级）；
2. 传入已按所属图谱过滤并排除 `outline-assistant/` 的未保存内容 `overrides`（MCP 无编辑器内存文档时传空 `Map` 即可）；
3. 注入本地化函数 `t`（复用 `l10n/bundle.l10n.zh-cn.json` 对应键）并注册 `tagList` / `noteFind` 两个只读 MCP 工具（工具名按 MCP 约定，如 `blockTagList` / `blockNoteFind` 或 `tagList` / `noteFind`）。

**回车 / 块内换行**也遵守这条边界：判断逻辑在 `src/core/blockSplit.ts`（纯函数），
`src/vscode/enterBehavior.ts` 只负责接收命令、执行编辑。新增按键行为时先写 core
计划函数与单测，再在适配层接线。

**不要拦截全局 `type` 命令来实现按键行为。** `type` 是全局命令，触发时不带
「哪个控件按的键」这一信息，而 `window.activeTextEditor` 只反映最后获得焦点的
文本编辑器。光标在 Copilot 聊天输入框里按回车时，聊天框派发 `type`，但
`activeTextEditor` 仍指向中间的 Markdown 文档，换行就被写进了笔记（实测造成
十几行空块）。正确做法是注册独立命令 + 在 `package.json` 的 `keybindings` 里用
`editorTextFocus` 限定作用域；条件不满足时回退 `default:type` 保留原生行为。

构建用 esbuild 打成单文件 CJS，`vscode` 保持 external（宿主提供）。

**工具设计以「往返次数」为第一指标。** 每次工具调用对模型都是一轮完整响应，
真实耗时远大于工具本身的执行时间。所以：能一次算完的不要拆成两次，
但也不要为了合并而在一个工具里塞进互相独立的职责。

由此产生三个约定：

- **`#blockLink` 是引用任务的默认入口**。它把「定位 → 生成 UUID → 算 `id::` 补丁
  → 算引用落点补丁」压成一次调用。拆分版（`#blockFind` + `#blockMakeRef` +
  手写引用）只保留给「只想补 ID、不写落点」这类单一需求。
- **寻找结构不要靠模型扫文件**。`#blockFind` 的 `headingsOnly` + `headingLevel`
  就是为此存在；模型用终端 grep 或 powershell 扫全库，既慢又容易漏。
- **读笔记默认「目录 → 精读」，不是整篇展开**。`#blockFind` 的 `outline: true`
  给目录（几百字符），`#blockRef` 的 `filePath` + 行范围读那一节。
  实测整篇展开体积是原文的 2.5 倍，2 万字符预算下 34 处引用只装得下 1 处——
  「一次给全」在这里是假象，只会换来截断和更多往返。

反过来，工具**不**替模型做需要判断的事：引用写在哪一段、用不用 embed、
说明文字写什么，都必须由调用方传参。工具只消除机械步骤和格式风险。

**输出体积是硬约束，不是可以「尽量塞」的软目标。** 任何新增工具或模式都要先
问：最坏情况下（引用最密、块最大）输出多大？超了就分批或降级为摘要，
不要让宿主替我们截断——宿主截断出来的半截内容会让模型得出片面结论。

## 验证

改完必须让 `npm run typecheck` 与 `npm test` 全绿——两者都通过才算完成。

**真实笔记库测试是这套测试里最有价值的部分。** `src/test/realGraph.smoke.test.ts` 与 `src/test/realGraph.notes.smoke.test.ts`
用 `TINE_GRAPH_ROOT` 环境变量指定图谱，缺省为上述用户笔记库路径；目录不存在时
整个 describe 自动 skip，所以 CI 上这两项不跑而其余照常。涉及解析、缩进、反链、
渲染或跨笔记检索的改动，在本地跑一遍真实库测试能抓出自造样例永远遇不到的边界。

新增行为时补几条聚焦用例，放进对应的既有 `*.test.ts`。这些测试断言的是
「真实笔记库上仍然可读且层级正确」，不是实现细节。

**临时验证脚本放 `d:/Projects/Intermediate Products`，不要放进仓库。**
需要拿真实库跑一次性验证（例如演算插入计划、对比补丁）时，用 esbuild 把
一个 `.ts` 探针打包成 CJS 再 `node` 执行，跑完删目录。探针只读，不许写笔记库。

`docs/PLAN.md` 记录着里程碑与开发期的完整踩坑经过，但它在 `.gitignore` 里，
只有本机存在。新克隆的仓库没有这份文件。

## 发版

唯一路径是推标签，其余由 `.github/workflows/release.yml` 完成。

用户授权发布后：

1. 改 `package.json` 的 `version`，在 `CHANGELOG.md` 顶部补条目。两者版本号必须一致，
   工作流第一步就会校验，不一致直接失败。
2. 提交并推送到 `main`。
3. 打标签并推送：

   ```bash
   git tag -a v0.3.7 -m "v0.3.7"
   git push origin refs/tags/v0.3.7
   ```

推送标签后工作流依次执行：校验版本一致 → 类型检查 → 单元测试 → 构建 → 打包 →
发布扩展市场 → 创建 GitHub Release 并上传 `*.vsix` 与 `notebook-instructions.zip`。
约一两分钟结束。**完成判据是工作流结论为 `success`，且市场版本列表与 Release 附件
都出现了新版本号**——只看工作流绿灯不够，市场端还要通过一次自动安全扫描才算真正
生效，此时商店状态会从 `Verifying` 变为可用。

认证走 **Trusted Publishing（OIDC 联邦身份）**，仓库内没有任何长期凭据。发布者端的
政策已配置为 `release.yml`，改动工作流文件名会让认证失效。微软已宣布 Azure DevOps
全局 PAT 于 2026-12-01 退役，因此本项目采用 OIDC 而非 PAT。

两个容易卡住的点：

- **市场发布成功但 Release 创建失败** 时，重推标签会被「版本已存在」挡下。此时手动
  补建 Release 即可，不要为了重跑工作流去 force push 标签。
- **扩展 ID `louis-15.block-reference-interpreter` 与 `publisher: louis-15` 都不可变更**，
  上架后改 ID 会让现有安装全部失效、旧链接 404。改名只动 `displayName`。

## 平台限制

这些是 VS Code 扩展 API 的硬边界，遇到需求时先确认可行性再动手：

| 机制 | 显示图标 | 左键单击 | 备注 |
|---|---|---|---|
| `InlayHint` | 否，label 只接受纯文本 | 否，强制 Ctrl | 挂 `command` 会自动追加「执行命令 (ctrl + 点击)」一行 |
| `DocumentLink` | 否 | 否，强制 Ctrl | 单击在编辑器里代表定位光标 |
| `TextEditorDecorationType` | 是，`contentIconPath` | 否 | 支持 `hoverMessage` |
| Webview 的 `<a>` | 是 | 是 | 需要 CSP nonce |

反链徽章与面板、展开全文都因此选了对应的机制——需要左键单击能力的地方必须用
Webview，代价是失去 Ctrl+F 与自由复制。

## 陷阱

每条都是实际踩过并修复的，重犯会得到同样的失败。

**装饰器的 `contentText` 属于装饰类型级属性。** 每个不同的引用计数都要单独
`createTextEditorDecorationType`，按计数缓存复用。想用一个类型改数字改不动。

**零宽装饰 range 落在行尾。** 写成 `(line, 0)` 会让 `after` 内容跑到整行文字前面。
正确位置是 `new Position(line, lineText.length)`。

**`contentIconPath` 在当前 `@types/vscode` 里只接受单个 `string | Uri`。** 深浅色双图标
要自己按 `activeColorTheme.kind` 选一个，并监听 `onDidChangeActiveColorTheme` 重建。

**悬停提示只挂一处。** `hint.tooltip` 与 `InlayHintLabelPart.tooltip` 同时设置，
或图标装饰与数字装饰都挂 `hoverMessage`，同一段文字会显示两遍。

**command 链接需要两个条件同时满足**，缺一个就静默失效：
`markdown.isTrusted = { enabledCommands: [...] }`，以及参数用
`encodeURIComponent(JSON.stringify(args))` 编码。

**CSP 的 `style-src 'nonce-...'` 会拦掉内联 style 属性。** 缩进层级、颜色等一律写成
预定义 class（`.d1`~`.d8`、`.lv1`~`.lv8`），不能用 `style="..."`。

**`vscode.workspace.findFiles` 首次调用要唤醒文件搜索服务，实测 0.5–0.9 秒。**
它是全量索引里最贵的一步，比读文件加解析还慢。图谱的文件范围其实是静态可枚举的
（include 默认带固定目录前缀），所以 `core/graphFiles.ts` 改为直接从 include 模式
取出目录前缀、递归那几个目录。**判定语义没有变**（仍用 `matchSimpleGlob`），
换掉的只是「怎么找」。没有静态前缀的模式（`**/*.md`）会自动退回从图谱根遍历。

**并发读取必须按原始顺序提交，不能按完成顺序。** `GraphIndex.byId` 用数组承载
重复 ID，提交顺序直接决定 `lookupBlocks` 的候选顺序；`listFiles()` 的顺序也会进
工具输出。按完成顺序提交会让两次重建的结果抖动，表现为「重复 ID 的候选顺序
每次都不一样」。

**并发读取会放大「重建期间的写入」这个竞态。** 重建先 `clear()` 再读，若这期间
watcher 或编辑器防抖直接 `updateFile`，数据会先写进索引、随后又被提交阶段记一次，
同一文件在 `byId` 里出现两次，表现为「重复 ID」误报。并发把窗口从几毫秒扩大到
几百毫秒，必须用 `PendingChangeQueue` 显式排队，结束后重放。**内存内容优先于磁盘**，
否则会丢掉用户未保存的编辑。

**计时必须用 `performance.now()`，且分项要按墙钟归集。** `Date.now()` 的毫秒截断
在上千文件累加后会让归因失真。并发场景下更不能「累加每个文件的等待时间」——
重叠的等待会被重复计入，出现「读取 2261ms / 总 179ms」这种自相矛盾的数字。
正确做法是两阶段：并发读完（墙钟计 readMs），再串行解析（墙钟计 parseMs）。

**`elapsedMs` 必须代表用户真实等待的时间。** 曾出现通知显示 0.6 秒、日志实际
1.5 秒的情况——因为 `elapsedMs` 漏算了文件枚举。任何「用户看得到的耗时」都要
把枚举算进去，否则用户会对优化效果产生错误认知。

**按行读取的范围对齐只能「向上扩到起始行的所属块」，不能因为父块重叠就吞下
它的子孙。** 真实笔记里一个章节标题块的 `endLine` 会覆盖整章（含所有子章节）；
若按「重叠就纳入整个 endLine」处理，请求 19 行会返回 333 行。
`core/lineSlice.ts` 的 `alignToBlocks` 已按此修正，并有防回归用例。

**跨模块传行号时必须说清坐标系，并为「喂给下游的那个」换算好。**
`sliceLines` 曾把 `parsed.references` 原样返回——那是**原文件绝对行号**，
而 `buildExpandedNoteWithBudget` 是按**切片内 0-based 下标**遍历的
（`for lineNumber = 0 .. lines.length`）。结果：只要起始行不是 0，
范围内的引用**一处也展不开**，而且不抛异常、不报错，头部还写着
「N 处引用，展开 0 处」，看起来像预算不足。这个 bug 活了一个版本，
因为唯一一条「切片 + 展开」的集成测试恰好从第 0 行开始，正好绕开。
现在 `SliceLinesResult` 同时给两份：`references`（相对坐标，喂给 expandNote）
与 `absoluteReferences`（绝对坐标，供展示）。

**任何「某函数能处理另一个函数的输出」的假设，都要有一条把真实输出喂进去的测试。**
上面那个 bug 的根因不是逻辑写错，而是**测试只断言了中间结果的形状**
（`references.length`、`uuid`），从没把它交给真正的下游。写这类工具的测试时，
优先测「端到端能产出预期结果」，而不是「中间对象字段对不对」。

**Tine 里 `###` 可能写在更深的缩进下，标题层级与块嵌套**不是**一一对应的。**
真实例子：`## 1.2` 的子块里塞了 `### 1.2.3`，而它下面又挂着 `2.3.1`/`2.3.2`。
按「下一个同级标题之前」算章节范围，`1.2.3` 只会得到 2 行（标题 + 属性），
子项整段丢失。`noteOutline.ts` 的兜底必须是 `endLine < block.endLine`
（覆盖整个子树），不能是 `endLine < block.startLine`（只覆盖首行）。

**自适应折叠要有空结果兜底。** 若一篇笔记有 41 个标题、全部是 `###`，
按「超过阈值就只列到 2 级」过滤后一条不剩，目录返回空数组，
而「是否被折叠」的判定仍为 true，调用方会提示「只列到二级」——
用户看到的是「有内容但被折叠」，实际什么都没有。折叠后为空时
应回落到最浅的那一层。

**参数语义相反时不要共用一个名字。** `headingLevel` 曾是两条路径共用的参数：
配 `headingsOnly` 时是**精确匹配**（只要那一层），配 `outline` 时是**上限匹配**
（列到那一层）。同一个名字、同一条 NLS 文案、相反的语义，调用方换条路径
就会拿到不同集合且毫无提示。现在目录用独立的 `outlineDepth`。

**文档里的绝对承诺必须与实现对齐。** 曾写过「summary 永远不会被预算截断」，
但代码里有 `truncate(..., maxOutputChars + 600)` 兜底。常规笔记确实触发不了，
但一旦触发就是**静默截断**——模型因为相信那句话不会去检查完整性，
比明确告知「只显示了前 N 条」危险得多。凡是「保证」「永不」这类措辞，
先确认真有条代码保证。

**`package.nls.json` / `package.nls.zh-cn.json` / `l10n/bundle.l10n.zh-cn.json` 里重复的键会静默取最后一个。** 多次改动累积出过
`tineBlockRef_readBlock.modelDescription` 定义两遍、以及 `l10n` 中 `(block data missing)` / `(empty block)` 重复的情况，旧定义被悄悄保留。
改文案后务必用脚本核对三个文件的键唯一性（`ConvertFrom-Json` 在部分版本会报错，也可按行检查 JSON 键）。

**多图谱隔离与跨库边界是硬规则。** Tine / Logseq 不支持跨图谱渲染 `((uuid))`，因此：

- 行内渲染、悬停预览、反链徽章/面板、展开全文与 `#blockCheck` 严格按**当前文档所属图谱**隔离；缺失 UUID 若存在于其他已加载图谱，仅附加文字提示，**不得跨库渲染**；
- `#blockLink` 必须校验 `destination` 与每个 `target` 的归一化 `graphRoot` 一致，否则明确拒绝，防止写出死链；
- 新建 ID 与补 ID（`#blockNewId`、`#blockMakeRef`、`blockIdService`）使用 `collectTakenUuidsAcrossGraphs` 跨全部已加载图谱联合查重，避免新生成冲突 UUID；
- `GraphRegistry` 是唯一编排入口：只挂载 1 份全局工作区/配置/文档监听器，对 `syncGraphs` / `rebuildAll` 做链式串行化（`readyPromise`）防止并发竞态；空窗口打开单文件时允许临时自动纳管。

**多图谱路径解析必须拦住逃逸与跨盘符路径。** `resolveRelativeFileAcrossGraphs` 需在 `path.resolve` 前先规范化并拦截显式 `..` 向上穿越与绝对路径；`isGraphContentFile` 需检查 `path.isAbsolute(relative)`，避免 Windows 跨盘符路径绕过归属判定。

**模板字符串内的 CSS 注释不能出现反引号。** `const STYLES = \`...\`` 里的 CSS 注释写了
反引号会提前终止字符串，报出的是一串看似无关的算术类型错误。

**渲染输出换算层级时跟随 `indentUnit`。** `renderBlockTree` 每行以 `indentUnit`
个空格表示一级，默认 2；`Math.floor(前导空格列数 / indentUnit)` 得到 depth。
调用方若显式传了别的 `indentUnit`，换算处要同步改，写死除数会错位。

**工具名有两套。** `registerTool` 用 `tineBlockRef_readBlock` 这类内部名，
模型与用户看到的是 `blockRef` / `blockNote` / `blockBacklinks` / `blockNewId` /
`blockFind` / `blockLink` / `blockMakeRef` / `blockCheck` / `tagList` / `noteFind`。写指令、写文档、
让 AI 引用时用后者，前者只在源码里出现。除 `blockNewId` 外的 9 个工具均支持可选参数
`graphRoot`（接受图谱根路径或唯一图谱名，用于在多图谱工作区限定范围或消歧同名相对路径）。

**块引用前面必须有空白，这是 Tine / Logseq 的原生规则。** 只识别「行首」或「空白之后」的 `((uuid))` 与 `{{embed`，`参考：((uuid))` 这种紧贴前文的写法在
本扩展里能扫到（所以 VS Code 里看着正常），粘回 Tine 却是死链。审计用
`reference-tight-prefix` 警告覆盖它。

判定时有个坑：正则只从内层 `((` 开始匹配，而 `{{embed ((uuid))}}` 的内层前面
永远是空格，直接看 `((` 前一个字符会漏判。必须先回退到 `{{` 的位置再判
（`refAuditScan.ts` 里的 `macro` 匹配）。生成侧则由 `buildRefBlockPlan` 在代码里
保证空格，不依赖模型手写。

**排除块外引用时不要用块下标当 key。** 反链合并曾用 `blockIndex` 作 key，
块外引用全是 -1，于是几十条被合并成「同块内重复引用 N 次」。必须区分
`block:{i}` 与 `line:{n}`。

**属性键的字符集必须收紧。** `[^\s:]+` 会把中文正文里的 `::` 当成属性行，
`id::` 就被插到正文后面去了。正确的是 `[A-Za-z0-9_./-]+`（真实库只有
`collapsed` / `id` / `tags` / `numbering` / `title` / `tine/*` / `heading` 等 ASCII 键）。
`refAuditScan.ts` 与 `render.ts` 里的属性正则必须与 `blockParser.ts` 保持一致，
否则会出现「解析器不认为是属性，渲染层却把该行隐藏了」的不一致。

**隐藏哪些属性只在 `hiddenProperties.ts` 维护一份。** 清单与 Tine 的
`BUILTIN_HIDDEN`（`crates/tine-outline/src/property_visibility.rs`）对齐，共 30 多项。
两处容易踩：`package.json` 的 `tineBlockRef.hideProperties` 默认值要跟着改，
否则「没配置」和「显式配置成旧默认」结果不同；键名比对要先过
`normalizePropertyKey`（小写 + `_`/空格→`-`），否则 `created_at::` 会漏隐藏。

**顶格 `# 标题` 是块，缩进的不是。** Tine / lsdoc 把行首无缩进的 `# 标题`
当作和 `- ` 并列的独立块，可以挂 `id::`、可以被引用。本插件原先只在文件开头
识别它，文件中部出现的第二个顶格标题会被丢弃，导致后一个标题下的子块并进
前一个标题的子树、`id::` 挂到错误的块——这是**同 UUID 在两边指向不同块**的隐患。
判定条件必须同时满足「行首无缩进」与「`#` 后是空白或行尾」：放宽前者会把
续行误判成块，放宽后者会把 `#标签` 当成标题。

**lsdoc 还会把缩进的 `# 标题` 当成 heading 块。** 本插件把它当父块续行，
两者不一致。真实笔记库中该写法为 0 例，所以暂不对齐；若将来出现，
先统计「这些行下面有没有 `id::`」再决定，别直接照搬 lsdoc 的行为。

**页面名优先 `title::`，其次文件名。** Tine 的规则是取**前言区**第一个非空
`title::`（`page_title_from_preamble`）。前言区由 `preamble.ts` 界定，止于第一个块，
所以块内部的 `title::` 属于那个块、不是页面名。页面名由 `buildBacklinkReport`
一次算好塞进 `BacklinkGroup.pageName`，四个渲染层直接读——不要在渲染层各自推导，
否则「面板显示标题、悬停显示文件名」会重新出现。

**跨笔记检索（`#tagList` / `#noteFind`）四条核心边界，移植到 Antigravity 时原样保留：**

- **`overrides` 严防串库、配置污染与大小写重复**：传入 `buildGraphLinkSnapshot` 前必须按所属图谱 `isIndexedFile` 过滤，并**硬编码排除**相对路径以 `outline-assistant/` 开头的文件（防用户覆写 `exclude` 后配置大纲混入检索）；合并 `index` 与 `overrides` 时必须按 `normalizeGraphKey` 去重，避免 Windows 盘符大小写差异导致同页出现两次。
- **MOC 白名单必须人工维护且不能漏登中转目录页**：绝不按出链数自动判目录页（真实库高出链前 20 多为普通人设页）；反之，若某中转目录页（如 `情报特务机构职能`）漏登在 `moc-tree.md`，`inMoc` 递归遇普通页即停，会导致下级子页搜不到并诱发 AI 怀疑漏查而退化成暴力正则搜索。
- **概念桥梁三类统一定义**：涵盖①未建页 `[[概念]]`（≥1 篇引用）、②纯空/仅 `tags::` 占位页（`bodyCharCount === 0` 且 ≥1 篇引用）、③有效正文 ≤150 字且 ≥3 篇引用的短页，**统一排除已登记 MOC 目录页**；`relatedTo` 点名已建页概念桥梁时置顶直接引用，避免被几十篇共享同一标签的无关页淹没。
- **`tags` 与 `inMoc` 严格分离、`query` 多词是严格 AND**：`tags` 只查前言区 `tags::`、`inMoc` 只查白名单目录树，绝不自动合并；`query` 空格拆分是严格 AND（不是 OR），需在工具描述与指令模板里明确禁止把多个同义词拼进同一 `query`。

## 体量

`src/vscode/indexService.ts` 曾达 734 行（超过 600 行红线），先后按职责拆分并瘦身为单图谱索引器，当前 **314 行**：
配置读取、文件系统适配、图谱根探测、变更重放、编辑器防抖各自独立成模块，
多图谱编排与路径路由分别落在 `src/vscode/graphRegistry.ts`、`src/core/multiGraph.ts` 与 `src/core/graphFileRouter.ts`
（见「架构」一节的归属表）。**这是拆分的模板**：先按职责切成纯函数模块，
再让原文件只保留编排。

当前超 400 行警戒线或压线的文件：`src/vscode/graphRegistry.ts`（**492 行**，已将纯路由决策拆至 `src/core/graphFileRouter.ts`；若继续增长可再拆汇总通知与分图谱日志）、
`src/core/backlinkHtml.ts`（**454 行**，超 400 行警戒线）、
`src/vscode/inlineRenderer.ts`（**398 行**，紧贴警戒线）、
`src/core/noteSearchRender.ts`（**395 行**，紧贴警戒线；后续继续扩展时建议按 `#tagList` 与 `#noteFind` 渲染拆成两个文件）。
新功能另开文件；要往这些文件里加逻辑时，先提出拆分方案再动手。
拆分时同步拆对应的 `src/test/*.test.ts`，保持覆盖率不变。

`src/core/blockParser.ts` 一度因新增「顶格标题是块」涨到 445 行，已按职责拆出
`src/core/preamble.ts`（frontmatter + 页面属性 → 第一个块的位置）与
`src/core/hiddenProperties.ts`（属性隐藏清单），并把「行形态识别」（`splitLines`、
`isAtxHeadingLine`）归到 `src/core/blockLine.ts`，主文件回落到 381 行。
`blockParser` 仍 re-export `splitLines`，老调用方不用改。

`backlinkReport.ts` 曾经是 670 行，已按「类型 / 文本 / 渲染」拆成
`backlinkReport.ts` + `backlinkReportTypes.ts` + `backlinkReportText.ts` +
`backlinkReportRender.ts`，对应测试也从单个 532 行的文件拆成
`backlinkReport.test.ts` + `backlinkReportRender.test.ts` + `backlinkReportFixture.ts`。

## 会被打进扩展包的东西

`.vscodeignore` 决定包内内容。`templates/github/instructions/` 里的指令模板必须
随包分发（用户在笔记库中引用它），`.github/`、`src/`、`docs/` 与测试不进包。

`notebook-instructions.zip` 不入库也不进包，由工作流在发布时从 `templates/`
现场生成——压缩包内必须是 `.github/instructions/文件名` 三层，多一层会让用户
解压后指令不生效。**本地那份 zip 会被 gitignore，容易忘记更新**：曾出现模板已改、
本地 zip 仍是两个版本前的情况，用户解压后拿到的是旧规则。

**指令文件装在用户笔记库里，扩展升级不会更新它。** 改了模板必须提醒用户重新
解压覆盖；判断依据是文件里有没有最新章节标题（当前为 `## 八、跨笔记检索（3 步漏斗）`）。这条要写进 CHANGELOG 与
README 的升级说明，否则用户会以为「装了新版本但 AI 不会用」是插件坏了。

模板内容有三条硬性要求，改动时不能丢：

1. frontmatter 的 `description` 必须同时覆盖「跨笔记找资料」「读」和「写」（提及 `#tagList`、`#noteFind`、`#blockFind`、`#blockRef`、`#blockLink` 等），否则 AI 在跨笔记或写笔记场景下匹配不到该指令；
2. 必须写明 `((` / `{{embed` 前面要有空格，且要给出正误对照；
3. 必须写明「最短路径」：禁止用终端或内置全文正则/通配符搜索扫库二次核验、禁止反复回读验证、整篇只跑一次 `#blockCheck`；
4. 必须写明「跨笔记 3 步漏斗」要点：`pages/` 平铺无物理子文件夹（“目录”指 MOC 目录页）、`query` 空格拆词是严格 AND 而非 OR、大类概览或“有哪些相关笔记”清单类问题拿到 `#noteFind` 结果后直接收口。
