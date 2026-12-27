# Block Reference Interpreter（块引用解读工具）

Read, render, navigate, and search Tine / Logseq `((uuid))` block references right inside VS Code — for both human reading and your AI assistant.

<a id="en"></a>

**English** ｜ [简体中文](#zh)

| Item | Detail |
|---|---|
| Extension ID | `louis-15.block-reference-interpreter` |
| Works with | Tine, Logseq, and compatible Markdown outline vaults |
| Platforms | Windows / macOS / Linux |
| Data safety | All AI tools and reading features are read-only; the only write action is the manual **Copy Reference / Embed** command (adds one `id::` line when missing) |
| License | MIT |

---

## Features

### Inline Rendering
- Displays `((uuid))` and `{{embed ((uuid))}}` (including full-width `（（ ））` and spaced variants) directly as the target block's title, so notes stay readable right inside VS Code.
- Uses **`activeLine` mode by default**: references render as titles while reading, and automatically reveal the raw `((uuid))` when your cursor moves onto that line so you can select, copy, and edit normally. You can also switch to `replace` (always show title) or `append` (keep UUID and append title).
- Missing targets are flagged as `⚠ Block not found`, and duplicate UUIDs show `(N duplicates)` so broken references stand out immediately.

### Hover Preview & Expanded View
- **Hover preview**: Hover over any block reference (including the `{{embed` prefix or brackets) to see the source file, line number, target block, and its child blocks.
- **Expanded view**: Click **Expand full text** in the hover card — or run a command to expand a single block, cursor reference, or whole note — to read the full content with restored outline indentation in a side panel. Left-click any source link to jump straight back to the original note with that line highlighted.

### Backlinks
- Brings Tine / Logseq-style backlinks to VS Code: every referenced block displays a `🔗 N` count badge at the end of its line.
- Hovering the badge lists referencing pages along with section breadcrumbs (e.g. `3 Performance › 3.2 Indexing`).
- Opening the full backlinks panel groups all references by page, restores indentation with expanded child blocks, supports collapsing individual branches or all branches at once (remembered across tab switches), and jumps to the exact line on a single left-click.

### Outline Editing & One-Click Reference Copy
- Active only inside indexed Tine / Logseq notes (ordinary Markdown folders are untouched):
  - **`Enter`** splits the current block into a sibling block (or turns a plain line into a `- ` outline block; empty blocks keep creating empty blocks).
  - **`Shift+Enter`** inserts a soft line break inside the current block while preserving indentation.
  - Code fences, frontmatter, tables, and chat inputs keep VS Code's native behavior.
- Right-click → **Copy Reference / Embed to Current Block**: works like Tine's copy-block-reference — if the block has no `id::` yet, one is inserted and saved automatically before copying `((uuid))` or `{{embed ((uuid))}}`.

### Multi-Graph & Live Sync
- Automatically detects any folder containing `pages/` and `logseq/` and builds the index in the background (~0.5–0.7s cold start on a 1,000+ note vault), with zero manual setup.
- Multi-root workspaces index all opened vaults in parallel, prefixing cross-graph search results with `[graph-name]` (automatically disambiguating duplicate folder names) while preventing invalid cross-graph `((uuid))` links.
- Stays in sync automatically with edits from Tine, Git/external changes, and even unsaved edits in VS Code — newly added IDs and references can be previewed immediately before saving.

### AI Reading, Writing & Cross-Note Discovery
- Ships **10 AI tools** so GitHub Copilot can truly understand and organize your vault:
  - **Read on demand**: inspect a note's outline (with line ranges and reference counts) and read only the needed section with references expanded, or scan all references via `summary` without blowing up context.
  - **Write references safely**: generate unique block IDs, link multiple existing blocks in one call (automatically adding `id::`, matching indentation, and guaranteeing the required leading space), and audit the result for broken links or formatting issues. Changes are returned as patches for Copilot's normal accept/reject review.
  - **Discover notes across the vault**: find relevant notes across hundreds or thousands of files by tag hierarchies, whitelisted directory (MOC) trees, linked notes / concept bridges, or keywords.

---

## Installation

Two steps — **both are required** if you want AI to use the tools:

### 1. Install the VS Code extension

Search for **Block Reference Interpreter** in the Extensions view, or install via CLI:

```bash
code --install-extension louis-15.block-reference-interpreter
```

- Marketplace: <https://marketplace.visualstudio.com/items?itemName=louis-15.block-reference-interpreter>
- Manual install: download `.vsix` from [Releases](https://github.com/Louis-15/block-reference-interpreter/releases) → `Ctrl+Shift+P` → **Extensions: Install from VSIX...**

### 2. Add the AI instructions file to your vault (required for AI)

Copilot does not automatically know these tools exist unless your vault includes the instructions file.

1. Download [`notebook-instructions.zip`](https://github.com/Louis-15/block-reference-interpreter/releases/latest/download/notebook-instructions.zip) from Releases and extract it directly into your **vault root**.
2. Confirm the resulting path is:
   ```text
   <vault root>/.github/instructions/block-reference.instructions.md
   ```
3. Start a new Copilot chat.

> **When upgrading the extension**, re-download `notebook-instructions.zip` and overwrite the file in your vault — extension updates never modify vault files.

---

## AI Tools (10)

Once the instructions file is in place, you can talk to Copilot in plain language and it will pick the right tools automatically:

| Tool | What it does |
|---|---|
| `#blockRef` | Read target block(s) by UUID, or read a specific line range of a note with block references expanded |
| `#blockNote` | Read an entire note with references summarized (`summary`), expanded (`expand`), or listed (`list` / `both`) |
| `#blockBacklinks` | Find all notes and sections that reference a given block UUID |
| `#blockFind` | Search blocks by keywords, list headings, or inspect a note's outline with line ranges and reference counts |
| `#blockNewId` | Generate 1–20 unique UUID v4 block IDs along with `id::` lines and reference templates |
| `#blockLink` | Link one or more existing blocks into a target note in one call (plans missing `id::` patches and reference lines without modifying files directly) |
| `#blockMakeRef` | Plan an `id::` insertion patch and reference text for a single block without modifying files |
| `#blockCheck` | Audit a note for dangling references, duplicate UUIDs, misplaced `id::` lines, malformed syntax, and missing leading spaces |
| `#tagList` | List the vault's tag hierarchy and registered MOC (Map of Content) index pages, with optional configuration health check |
| `#noteFind` | Discover notes across the vault by front-matter `tags`, whitelisted `inMoc` directory trees, `relatedTo` links/siblings/concept bridges, or keyword `query` |

### Optional: Tag Tree & MOC Directory Tree (`outline-assistant/`)

To unlock structured tag hierarchies and multi-level directory traversal for `#tagList` and `#noteFind`, create an optional `outline-assistant/` folder at your vault root (read-only, ignored by normal note indexing; everything still works without it):

- `outline-assistant/tag-tree.md` — your controlled tag hierarchy in plain `- ` outline format (supports multiple parents).
- `outline-assistant/moc-tree.md` — your list of index / MOC pages (declare the root index on line 1 with `index:: <Page Name>`):

```markdown
index:: Index

- Index
  - Plot
  - Characters
    - Character Tags
```

---

## Shortcuts, Commands & Common Settings

### Shortcuts (active inside indexed Tine / Logseq notes only)

| Shortcut | Action |
|---|---|
| `Enter` | Split current block into a sibling block (or insert `- ` on a plain line) |
| `Shift+Enter` | Insert a soft line break inside the current block |
| Right-click → **Copy Reference / Embed to Current Block** | Insert `id::` if missing, save, and copy `((uuid))` or `{{embed ((uuid))}}` |

### Frequently used commands (`Ctrl+Shift+P` → `Block Reference:`)

- **Expand Current Note** / **Expand Reference at Cursor** / **Expand Block by UUID**
- **Open Backlinks Panel** / **Show Backlinks for Reference at Cursor**
- **Copy Reference to Current Block** / **Copy Embed to Current Block**
- **Select Tine Graph Directory** / **Rebuild Index** / **Show Log**

### Key settings (search `tineBlockRef` in VS Code Settings)

| Setting | Default | Description |
|---|---|---|
| `tineBlockRef.language` | `auto` | Runtime message language (`auto` / `en` / `zh-cn`) |
| `tineBlockRef.graphRoots` | `[]` | Extra Tine graph root folders (merged with auto-detected workspace folders) |
| `tineBlockRef.inlineRender.enabled` | `true` | Render `((uuid))` inline as the target block title |
| `tineBlockRef.inlineRender.mode` | `activeLine` | `activeLine` (reveal UUID on cursor line) / `replace` / `append` |
| `tineBlockRef.enterSplitBlock` | `true` | Enable Tine-style `Enter` and `Shift+Enter` inside graph notes |
| `tineBlockRef.backlinks.style` | `inline` | Backlink counter style: `inline` (`🔗 N` badge) / `lens` / `off` |
| `tineBlockRef.backlinks.panel` | `html` | Backlinks panel format: `html` (one-click jump) / `text` (Ctrl+F & copy) |

---

## FAQ

- **AI does not call the tools**: Check `Ctrl+Shift+P` → **Chat: Open Customizations → Instructions → Workspace** to verify `block-reference.instructions.md` is loaded, start a new chat, and confirm the tools are enabled in the chat tool picker.
- **Backlink `🔗 N` badges do not appear**: Make sure VS Code's `editor.inlayHints.enabled` is not `off` (or set `tineBlockRef.backlinks.style` to `lens`), and confirm the block is actually referenced elsewhere.
- **Vault not detected automatically**: Open the **folder** containing both `pages/` and `logseq/` (not a single file), or run **Block Reference: Select Tine Graph Directory**.
- **A pasted reference does not render in Tine / Logseq**: Tine / Logseq require a space (or start of line) before `((uuid))` and `{{embed`. For example, write `See ((uuid))` instead of `See:((uuid))`.
- **Does this extension modify my notes?**: All AI tools and reading features are read-only. Only the manual **Copy Reference / Embed** command writes an `id::` line when needed; AI write actions return patches for Copilot's normal accept/reject review.

---

<a id="zh"></a>

**[English](#en)** ｜ 简体中文

在 VS Code 中解析、渲染与检索 Tine / Logseq 笔记的 `((uuid))` 块引用，让人工阅读与 AI 助手都能直接读懂引用背后的真实内容。

| 项目 | 说明 |
|---|---|
| 扩展 ID | `louis-15.block-reference-interpreter` |
| 适用软件 | Tine、Logseq 及使用相同块引用语法的 Markdown 大纲笔记库 |
| 运行平台 | Windows / macOS / Linux |
| 数据安全 | 所有 AI 工具与读取功能均只读；唯一写盘操作是手动执行「复制当前块的引用 / 嵌入引用」（缺 `id::` 时补一行并保存） |
| 许可证 | MIT |

---

## 核心功能

### 行内渲染
- 直接把源码中的 `((uuid))`、`{{embed ((uuid))}}`（同时兼容中文输入法全角 `（（ ））` 与带空格变体）显示为目标块标题，在 VS Code 里也能像在 Tine / Logseq 中一样流畅阅读。
- **默认采用 `activeLine` 模式**：浏览时显示清爽标题，光标移到所在行时自动还原真实 `((uuid))`，选中、复制、编辑都不受影响；也支持切换为始终隐藏原文（`replace`）或在原文后追加标题（`append`）。
- 目标块被删除时会醒目标注 `⚠ 块不存在`，同一 UUID 重复定义时会提示 `（N 处重复）`，及时发现失效引用。

### 悬停预览与展开全文
- **悬停预览**：鼠标移到任意块引用上（包括 `{{embed` 前缀和括号位置），即可直接预览目标块的来源文件、行号、正文及下级子块。
- **展开全文**：点击悬停框中的「展开全文」，或通过命令面板展开单个块 / 光标处引用 / 整篇笔记，在侧边面板中以还原缩进的大纲形式完整阅读；每个块都附带可点击的来源路径，左键单击直接跳回原笔记并选中对应行。

### 反向链接
- 复刻 Tine / Logseq 的反链体验：每个被其他笔记引用过的块，行尾都会显示 `🔗 N` 引用计数徽章。
- 鼠标悬停在徽章上即可查看引用该块的页面清单与所在章节面包屑（例如 `3 性能优化 › 3.2 索引策略`）。
- 打开「完整反链面板」可按页面分组通读全部引用，还原缩进并展开引用处的全部子块，支持单条折叠 / 全部折叠（切换标签页自动记住状态），左键单击块标题直接跳转。

### 大纲编辑与一键复制引用
- 仅在已索引的 Tine / Logseq 笔记内生效，不影响其他普通 Markdown 仓库：
  - **`Enter`**：将当前块拆分为同级新块（在普通正文行插入 `- ` 转为大纲块；在空块上回车继续新建空块）；
  - **`Shift+Enter`**：在当前块内插入软换行并保持缩进，不产生新块；
  - 代码块、frontmatter、表格以及聊天输入框中自动保持 VS Code 原生行为。
- 右键菜单「**复制当前块的引用 / 嵌入引用**」：手感同 Tine 的复制块引用——如果当前块还没有 `id::`，会自动补上一行并保存，再把 `((uuid))` 或 `{{embed ((uuid))}}` 复制到剪贴板。

### 多图谱与全自动实时同步
- 打开同时包含 `pages/` 与 `logseq/` 的文件夹即自动识别并后台建索引（千篇级笔记库约 0.5–0.7 秒冷启动），无需任何手动配置。
- 多根工作区（如同时打开「理论库」与「正文库」）自动并行索引全部图谱，跨库结果自动带 `[图谱名]` 前缀，同名文件夹自动附带父目录区分，且严格隔离单图谱边界，避免写出跨库死链。
- 无论是在 Tine 中保存、通过 Git 等外部工具修改，还是在 VS Code 中刚输入完尚未保存的内容，索引都会自动增量更新，改完即可实时悬停预览。

### AI 深度读写与跨笔记检索
- 内置 **10 个专用 AI 工具**，让 Copilot 真正读懂并协助维护你的笔记库：
  - **按需精读**：先看笔记目录（每节行范围与引用数），再按需精读指定章节并自动展开块引用，或用 `summary` 快速扫览整篇引用的规模，避免整篇展开撑爆上下文；
  - **安全写引用**：自动生成不重复的块 ID，一次调用即可批量链接多个已有块（自动补 `id::`、对齐缩进、保证引用前空格），写完一键审计悬空引用与格式问题；所有改动以补丁形式交给 Copilot 审核，随时可一键撤销；
  - **跨笔记找资料**：支持按受控标签树（含多父展开）、白名单目录树（多级穿透与骨架浏览）、关联笔记/概念桥梁以及关键词，在几百上千篇笔记中快速定位目标资料。

---

## 安装步骤

共两步，如需让 AI 使用工具，**两步都需要完成**：

### 第一步：安装 VS Code 扩展

在 VS Code 扩展面板搜索 **块引用解读工具**（Block Reference Interpreter）直接安装，或执行命令：

```bash
code --install-extension louis-15.block-reference-interpreter
```

- 扩展市场：<https://marketplace.visualstudio.com/items?itemName=louis-15.block-reference-interpreter>
- 离线安装：从 [Releases](https://github.com/Louis-15/block-reference-interpreter/releases) 下载 `.vsix` → `Ctrl+Shift+P` → **Extensions: Install from VSIX...**

### 第二步：为笔记库添加 AI 指令文件（AI 调用必需）

没有指令文件时，Copilot 默认直接读源码里的 `((uuid))`，不会主动调用本扩展工具。

1. 从 Releases 下载最新 [`notebook-instructions.zip`](https://github.com/Louis-15/block-reference-interpreter/releases/latest/download/notebook-instructions.zip)，直接解压到**笔记库根目录**。
2. 确认文件路径为：
   ```text
   <笔记库根目录>/.github/instructions/block-reference.instructions.md
   ```
3. 新建一个 Copilot 对话即可生效。

> **升级扩展后请记得更新指令文件**：扩展升级不会自动改动你的笔记库，发布新版本后请重新下载 `notebook-instructions.zip` 覆盖原文件。

---

## 10 个 AI 工具一览

配置好指令文件后，直接用自然语言向 Copilot 提问即可，不需要背工具名；如需显式指定，全部 10 个工具及用途如下：

| 工具名 | 作用 |
|---|---|
| `#blockRef` | 按 UUID 读取目标块及其子块，或按行范围精读某篇笔记的指定章节并展开引用 |
| `#blockNote` | 读取整篇笔记的块引用：支持规模摘要（`summary`）、全文展开（`expand`）或引用清单（`list` / `both`） |
| `#blockBacklinks` | 查询某个块 UUID 被哪些笔记的哪些章节引用（带面包屑路径） |
| `#blockFind` | 按关键词搜索块、列出笔记标题，或生成笔记目录（含每节行范围与引用数） |
| `#blockNewId` | 生成 1–20 个唯一 UUID v4 块 ID、对应 `id::` 属性行与引用模板 |
| `#blockLink` | 一次调用为多个已有块规划补 `id::` 与目标落点引用补丁（不直接改盘，自动拒绝跨图谱引用） |
| `#blockMakeRef` | 为单个缺少 `id::` 的块规划插入补丁与引用文本（不直接改盘） |
| `#blockCheck` | 审计笔记中的悬空引用、重复 UUID、`id::` 位置错误、畸形引用与引用前缺空格问题 |
| `#tagList` | 列出笔记库的受控标签大纲与已登记目录页清单，支持可选配置体检（`includeIssues: true`） |
| `#noteFind` | 跨笔记检索：支持按前言区 `tags`、白名单目录树 `inMoc`、关联笔记或概念桥梁 `relatedTo` 以及关键词 `query` 发现笔记 |

### 可选配置：标签树与目录树（`outline-assistant/`）

如果你希望 `#tagList` 和 `#noteFind` 理解笔记库的标签层级与多级目录页，可在笔记库根目录新建可选文件夹 `outline-assistant/`（插件只读、默认不混入普通笔记索引；不建也能正常使用）：

- `outline-assistant/tag-tree.md`：纯 `- ` 缩进的受控标签层级表（支持多父标签）。
- `outline-assistant/moc-tree.md`：纯 `- ` 缩进的目录页（MOC）白名单，首行可用 `index:: <总入口页名>` 声明总入口：

```markdown
index:: 索引

- 索引
  - 事业线
  - 爱情线
  - 人物
    - 人设标签
```

---

## 快捷键、常用命令与关键设置

### 快捷键（仅在已索引的 Tine / Logseq 笔记内生效）

| 操作 | 效果 |
|---|---|
| `Enter` | 将当前块拆分为同级新块（在普通正文行插入 `- ` 转为大纲块） |
| `Shift+Enter` | 在当前块内插入软换行，保持缩进不建新块 |
| 右键 → **复制当前块的引用 / 嵌入引用** | 缺 `id::` 时自动补上并保存，随后复制 `((uuid))` 或 `{{embed ((uuid))}}` |

### 常用命令（`Ctrl+Shift+P` → 搜索「块引用：」）

- **展开当前笔记为可读版** / **展开光标处的块引用** / **按 UUID 展开单个块**
- **打开反链面板** / **查看光标处块引用的反向链接**
- **复制当前块的引用** / **复制当前块的嵌入引用**
- **选择 Tine 图谱目录** / **重建索引** / **显示日志**

### 常用设置（在 VS Code 设置中搜索 `tineBlockRef` 查看全部选项）

| 设置项 | 默认值 | 说明 |
|---|---|---|
| `tineBlockRef.language` | `auto` | 运行时文案语言：`auto`（跟随 VS Code）/ `en` / `zh-cn` |
| `tineBlockRef.graphRoots` | `[]` | 额外指定的图谱根目录列表（会与工作区自动探测结果合并去重） |
| `tineBlockRef.inlineRender.enabled` | `true` | 是否在编辑器中将 `((uuid))` 显示为块标题 |
| `tineBlockRef.inlineRender.mode` | `activeLine` | `activeLine`（光标行显示原文）/ `replace`（始终隐藏原文）/ `append`（追加标题） |
| `tineBlockRef.enterSplitBlock` | `true` | 是否在图谱笔记内启用 Tine 风格的回车拆块与 `Shift+Enter` 软换行 |
| `tineBlockRef.backlinks.style` | `inline` | 反链计数呈现方式：`inline`（行尾 `🔗 N` 徽章）/ `lens`（块上方一行）/ `off` |
| `tineBlockRef.backlinks.panel` | `html` | 反链面板模式：`html`（左键直接跳转）/ `text`（支持 Ctrl+F 与自由复制） |

---

## 常见问题

- **AI 不调用工具**：在 `Ctrl+Shift+P` → **Chat: Open Customizations → Instructions → Workspace** 中确认 `block-reference.instructions.md` 已加载，刷新开启新对话，并在聊天输入框工具选择器中确认工具已勾选。
- **看不到 `🔗 N` 反链徽章**：检查 VS Code 设置 `editor.inlayHints.enabled` 是否被关掉（或将 `tineBlockRef.backlinks.style` 改为 `lens`），并确认该块确实被其他笔记引用过。
- **没有自动识别笔记库**：请以**文件夹**形式打开同时包含 `pages/` 与 `logseq/` 的目录（不要只打开单个文件），或执行命令「块引用：选择 Tine 图谱目录」手动指定。
- **写进笔记的引用在 Tine / Logseq 里没有渲染**：Tine / Logseq 要求 `((uuid))` 与 `{{embed` 位于行首或空格之后。例如应写 `- 参考： ((uuid))` 而不是紧贴冒号的 `- 参考：((uuid))`。
- **插件会擅自修改我的笔记吗？**：不会。所有 AI 工具与读取功能均为只读；只有你主动执行右键「复制当前块的引用 / 嵌入引用」时才会在缺 ID 时补一行 `id::` 并保存。AI 写入操作只生成补丁，经由 Copilot 正常的接受/拒绝流程落盘。
