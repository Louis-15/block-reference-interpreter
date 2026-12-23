/**
 * 纯 Logseq 大纲树解析器（零 `vscode` 依赖）。
 *
 * 供 `<graphRoot>/outline-assistant/tag-tree.md` 与 `moc-tree.md` 共用。
 * 设计约束：
 * - 复用 `parseMarkdown` 处理缩进（2 空格 / 4 空格 / Tab 混用）、BOM、CRLF 与代码块；
 * - **只把 `- ` 列表块当作节点**：遇到顶格 `# 标题`（`!isSourceBlockLine`）或空 `-` 块时跳过自身，
 *   并将其有效 `- ` 子块上移挂到外层父节点（或根），避免 Markdown 分组标题吞掉下面缩进的标签/目录；
 * - 节点文本若包含 `[[...]]`，优先取首个链接目标（截去 `|别名` / `#小节`），绝不剥中文括号 `（…）`；
 * - 从 `moc-tree.md` 前言区提取 `index:: <总入口页名>`；未写 `index::` 且大纲仅有一个顶级节点时，
 *   默认将该唯一顶级节点识别为总入口；
 * - 支持多父（同一节点在不同分支重复出现）、自动去重并检测有向环。
 */

import { isSourceBlockLine, parseSourceBlockLine } from './blockLine';
import { parseMarkdown } from './blockParser';
import type { ParsedFile } from './types';

/** 匹配前言区的 `index:: <页名>`（大小写不敏感）。 */
const INDEX_PROPERTY_REGEX = /^\s*index::[ \t]*(.*)$/i;

/** 匹配节点内的 `[[目标]]`（允许内部无嵌套方括号）。 */
const WIKI_LINK_IN_NODE_REGEX = /\[\[([^[\]]+)\]\]/;

/** 大纲树中检测到的环路径（节点展示名数组，首尾相同）。 */
export interface OutlineTreeCycle {
	path: string[];
}

/** 解析后的大纲树结构。 */
export interface OutlineListTree {
	/** 顶级节点（保留大纲出现顺序，去重）。 */
	roots: string[];
	/** 归一化键（小写）→ 原始展示名（保留首次出现形态）。 */
	allNodes: Map<string, string>;
	/** 归一化键 → 直接子节点键列表（去重且保序）。 */
	childrenOf: Map<string, string[]>;
	/** 归一化键 → 直接父节点键列表（去重且保序，支持多父）。 */
	parentsOf: Map<string, string[]>;
	/** 节点出现时与树中其他位置的大小写差异记录。 */
	caseVariants: Array<{ canonical: string; variant: string }>;
	/** 检测到的环路径列表。 */
	cycles: OutlineTreeCycle[];
	/** 前言区显式声明的 `index::` 原值（归一化后），未写时为 undefined。 */
	explicitIndexPage?: string;
	/** 最终生效的总入口页名：优先 `explicitIndexPage`，否则唯一顶级节点。 */
	indexPage?: string;
}

/** 归一化大纲树节点名称（支持可选去除标签 `#` 前缀）。 */
export function normalizeOutlineNodeName(raw: string, stripHashPrefix = false): string {
	let value = raw.trim();
	// 剥离成对外层引号。
	while (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'")))
	) {
		value = value.slice(1, -1).trim();
	}

	if (stripHashPrefix && value.startsWith('#')) {
		value = value.replace(/^#+/, '').trim();
	}

	// 若节点含 `[[页面名]]`（可能后面跟着备注或说明），优先取方括号里的目标。
	const wikiMatch = WIKI_LINK_IN_NODE_REGEX.exec(value);
	if (wikiMatch && wikiMatch[1]) {
		let target = wikiMatch[1].trim();
		// 截去 `|别名` 与 `#小节` 后缀，得到真实页名。
		const pipeIdx = target.indexOf('|');
		if (pipeIdx >= 0) {
			target = target.slice(0, pipeIdx).trim();
		}
		const hashIdx = target.indexOf('#');
		if (hashIdx >= 0) {
			target = target.slice(0, hashIdx).trim();
		}
		return target.trim();
	}

	// 成对剥离可能存在的空余 `[[ ]]` 外壳（绝不剥中文括号 `（…）`）。
	while (value.startsWith('[[') && value.endsWith(']]') && value.length > 4) {
		value = value.slice(2, -2).trim();
	}

	if (stripHashPrefix && value.startsWith('#')) {
		value = value.replace(/^#+/, '').trim();
	}

	return value.trim();
}

/** 解析前言区 `index::` 声明。 */
function extractExplicitIndexPage(parsed: ParsedFile): string | undefined {
	for (const line of parsed.pageProperties) {
		const match = INDEX_PROPERTY_REGEX.exec(line);
		if (!match) {
			continue;
		}
		const rawValue = (match[1] ?? '').trim();
		if (!rawValue) {
			continue;
		}
		const normalized = normalizeOutlineNodeName(rawValue, false);
		if (normalized) {
			return normalized;
		}
	}
	return undefined;
}

/** 往邻接表里追加边（自动去重并保序）。 */
function pushUnique(map: Map<string, string[]>, key: string, value: string): void {
	let list = map.get(key);
	if (!list) {
		list = [];
		map.set(key, list);
	}
	if (!list.includes(value)) {
		list.push(value);
	}
}

/**
 * 解析纯 Logseq 大纲文本为有向树/DAG 结构。
 *
 * 关键行为：
 * - `stripHashPrefix`：解析 `tag-tree.md` 时传 `true`（把 `#标签` 归一化为 `标签`）；
 *   解析 `moc-tree.md` 时传 `false`（目录页名不剥 `#`）。
 * - 遇到顶格 `# 标题` 块或空 `-` 块时，跳过自身但把它的 `- ` 子块上移挂到外层父节点。
 */
export function parseOutlineListTree(
	content: string,
	options: { stripHashPrefix?: boolean; filePath?: string; inferSingleRootAsIndex?: boolean } = {},
): OutlineListTree {
	const stripHashPrefix = options.stripHashPrefix ?? false;
	const inferSingleRootAsIndex = options.inferSingleRootAsIndex ?? false;
	const parsed = parseMarkdown(options.filePath ?? 'outline-list.md', content);

	const allNodes = new Map<string, string>();
	const childrenOf = new Map<string, string[]>();
	const parentsOf = new Map<string, string[]>();
	const roots: string[] = [];
	const rootKeys = new Set<string>();
	const caseVariants: Array<{ canonical: string; variant: string }> = [];
	const recordedVariants = new Set<string>();

	const ensureNode = (rawName: string): string => {
		const key = rawName.toLowerCase();
		const existing = allNodes.get(key);
		if (existing === undefined) {
			allNodes.set(key, rawName);
			return key;
		}
		if (existing !== rawName) {
			const variantTag = `${key}::${rawName}`;
			if (!recordedVariants.has(variantTag)) {
				recordedVariants.add(variantTag);
				caseVariants.push({ canonical: existing, variant: rawName });
			}
		}
		return key;
	};

	const addRoot = (nodeKey: string): void => {
		if (!rootKeys.has(nodeKey)) {
			rootKeys.add(nodeKey);
			roots.push(allNodes.get(nodeKey) ?? nodeKey);
		}
	};

	/**
	 * 递归遍历块子树。
	 *
	 * 只把 `- ` 列表行且归一化后非空的块视为树节点；
	 * 顶格 `# 标题` 块或空 `-` 块只透传 `parentKey`，实现子节点上移不丢失。
	 */
	const visitBlock = (blockIndex: number, parentKey: string | undefined): void => {
		const block = parsed.blocks[blockIndex];
		if (!block) {
			return;
		}
		const firstLine = block.ownLines[0] ?? '';
		let nextParentKey = parentKey;

		if (isSourceBlockLine(firstLine)) {
			const info = parseSourceBlockLine(firstLine);
			const nodeName = info ? normalizeOutlineNodeName(info.content, stripHashPrefix) : '';
			if (nodeName) {
				const nodeKey = ensureNode(nodeName);
				if (parentKey === undefined) {
					addRoot(nodeKey);
				} else {
					pushUnique(childrenOf, parentKey, nodeKey);
					pushUnique(parentsOf, nodeKey, parentKey);
				}
				nextParentKey = nodeKey;
			}
		}

		for (const childIndex of block.children) {
			visitBlock(childIndex, nextParentKey);
		}
	};

	for (let i = 0; i < parsed.blocks.length; i++) {
		const block = parsed.blocks[i];
		if (block && block.parent === -1) {
			visitBlock(i, undefined);
		}
	}

	const cycles = detectCycles(allNodes, childrenOf);
	const explicitIndexPage = extractExplicitIndexPage(parsed);
	let indexPage = explicitIndexPage;
	if (!indexPage && inferSingleRootAsIndex && roots.length === 1) {
		indexPage = roots[0];
	}

	return {
		roots,
		allNodes,
		childrenOf,
		parentsOf,
		caseVariants,
		cycles,
		explicitIndexPage,
		indexPage,
	};
}

/**
 * 使用三色 DFS 检测大纲树中的所有简单有向环。
 *
 * 按 `nodeKey` 规范去重，避免多父 DAG 中重复报告同一条环。
 */
function detectCycles(
	allNodes: ReadonlyMap<string, string>,
	childrenOf: ReadonlyMap<string, readonly string[]>,
): OutlineTreeCycle[] {
	const state = new Map<string, 0 | 1 | 2>();
	const stack: string[] = [];
	const cycles: OutlineTreeCycle[] = [];
	const seenCycleKeys = new Set<string>();

	const dfs = (nodeKey: string): void => {
		state.set(nodeKey, 1);
		stack.push(nodeKey);

		for (const childKey of childrenOf.get(nodeKey) ?? []) {
			const childState = state.get(childKey) ?? 0;
			if (childState === 1) {
				const startIdx = stack.indexOf(childKey);
				const cycleKeys = [...stack.slice(startIdx), childKey];
				// 以循环最小轮转做去重键，防止同一个环从不同入口被报多次。
				const signature = canonicalizeCycle(cycleKeys.slice(0, -1));
				if (!seenCycleKeys.has(signature)) {
					seenCycleKeys.add(signature);
					cycles.push({
						path: cycleKeys.map((key) => allNodes.get(key) ?? key),
					});
				}
			} else if (childState === 0) {
				dfs(childKey);
			}
		}

		stack.pop();
		state.set(nodeKey, 2);
	};

	for (const nodeKey of allNodes.keys()) {
		if ((state.get(nodeKey) ?? 0) === 0) {
			dfs(nodeKey);
		}
	}

	return cycles;
}

/** 取环上节点的字典序最小轮转作为唯一签名。 */
function canonicalizeCycle(keys: string[]): string {
	if (keys.length === 0) {
		return '';
	}
	let best = keys.join('->');
	for (let i = 1; i < keys.length; i++) {
		const rotated = [...keys.slice(i), ...keys.slice(0, i)].join('->');
		if (rotated < best) {
			best = rotated;
		}
	}
	return best;
}

/**
 * 收集某个节点的全部后代节点键（不含自身，自动防环）。
 *
 * 用于 `#noteFind` 的 `includeChildren: true` 以及目录树挂载展开。
 */
export function collectDescendants(
	tree: OutlineListTree,
	nodeKey: string,
	maxDepth = Number.POSITIVE_INFINITY,
): Set<string> {
	const normalized = nodeKey.toLowerCase();
	const result = new Set<string>();
	const visited = new Set<string>([normalized]);
	const queue: Array<{ key: string; depth: number }> = [{ key: normalized, depth: 0 }];

	while (queue.length > 0) {
		const current = queue.shift()!;
		if (current.depth >= maxDepth) {
			continue;
		}
		for (const childKey of tree.childrenOf.get(current.key) ?? []) {
			if (visited.has(childKey)) {
				continue;
			}
			visited.add(childKey);
			result.add(childKey);
			queue.push({ key: childKey, depth: current.depth + 1 });
		}
	}

	return result;
}

/** 收集某个节点的全部祖先节点键（不含自身，自动防环）。 */
export function collectAncestors(tree: OutlineListTree, nodeKey: string): Set<string> {
	const normalized = nodeKey.toLowerCase();
	const result = new Set<string>();
	const stack: string[] = [normalized];
	const visited = new Set<string>([normalized]);

	while (stack.length > 0) {
		const current = stack.pop()!;
		for (const parentKey of tree.parentsOf.get(current) ?? []) {
			if (visited.has(parentKey)) {
				continue;
			}
			visited.add(parentKey);
			result.add(parentKey);
			stack.push(parentKey);
		}
	}

	return result;
}

/**
 * 把大纲树渲染成纯 Logseq `- ` 缩进大纲（无 `├─` / `└─` 制表线）。
 *
 * 调用方传入 `formatNode` 可附加篇数或状态标注；内部按调用栈 `onStack` 防环，
 * 多父节点会在各自父分支下独立展示，避免漏掉挂接关系。
 */
export function renderOutlineListTree(
	tree: OutlineListTree,
	formatNode: (displayName: string, key: string) => string = (name) => name,
	indentUnit = 2,
): string[] {
	const lines: string[] = [];

	const renderNode = (key: string, depth: number, onStack: Set<string>): void => {
		const displayName = tree.allNodes.get(key) ?? key;
		const indent = ' '.repeat(depth * indentUnit);
		if (onStack.has(key)) {
			lines.push(`${indent}- ${formatNode(displayName, key)} [环]`);
			return;
		}
		lines.push(`${indent}- ${formatNode(displayName, key)}`);
		onStack.add(key);
		for (const childKey of tree.childrenOf.get(key) ?? []) {
			renderNode(childKey, depth + 1, onStack);
		}
		onStack.delete(key);
	};

	for (const rootName of tree.roots) {
		renderNode(rootName.toLowerCase(), 0, new Set());
	}

	return lines;
}
