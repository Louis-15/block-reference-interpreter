/**
 * 目录页（MOC）白名单索引与防环递归遍历（零 `vscode` 依赖）。
 *
 * 骨架、同节兄弟与 5 档打分拆至 `mocScoring.ts`；此处继续 re-export 保持调用简洁。
 * 核心规则（D7 / D8）：
 * - 严格只穿透 `moc-tree.md`（含 `index::`）登记过的目录页，遇普通笔记即停；
 * - 递归边取「正文 `[[页面]]` 边 ∪ `moc-tree.md` 缩进子项边」（后者标 `viaTreeMount: true`）；
 * - 按调用栈 `onStack` 防环、保留跨分支多路径（合并标 `alsoAtCount`），总节点上限 `500`；
 * - `maxMocDepth` 默认 `3`（范围 `1–5`，`1` = 仅起点页自身）。
 */

import { buildBlockAncestorTitles } from './blockPath';
import {
	cleanBreadcrumbText,
	resolvePageSelector,
	type GraphLinkSnapshot,
	type SnapshotPage,
} from './noteLinks';
import type { OutlineListTree } from './outlineListTree';

export {
	buildMocSkeleton,
	computeMocSiblingScores,
	scoreMocTraversedItem,
	type MocSkeletonSection,
} from './mocScoring';

/** 目录递归默认最大访问节点数预算。 */
export const MOC_NODE_BUDGET = 500;

/** 单个目录页中的一条去重后条目。 */
export interface MocEntry {
	targetPathKey?: string;
	conceptKey?: string;
	label: string;
	mocPathKey: string;
	sectionPath: string;
	parentSection: string;
	notes: string[];
	blockIndex: number;
	parentBlockIndex: number;
	viaTreeMount: boolean;
	isRegisteredMoc: boolean;
}

/** 递归遍历后归并的一条候选结果。 */
export interface MocTraversedItem {
	entry: MocEntry;
	ancestorMocs: string[];
	depth: number;
	alsoAtCount: number;
	viaTreeMount: boolean;
}

/** 某篇笔记的目录归属信息（用于 `relatedTo` 顶部导航链）。 */
export interface MocMembership {
	mocName: string;
	mocPathKey: string;
	sectionPath: string;
	viaTreeMount: boolean;
}

/** 构建好的全图谱目录索引。 */
export interface MocIndex {
	registeredMocKeys: Set<string>;
	entriesByMoc: Map<string, MocEntry[]>;
	mocsOfPage: Map<string, MocMembership[]>;
	indexPageKey?: string;
}

/** 为图谱快照与 `moc-tree.md` 构建结构化目录索引。 */
export function buildMocIndex(
	snapshot: GraphLinkSnapshot,
	mocTree?: OutlineListTree,
): MocIndex {
	const registeredMocKeys = new Set<string>();
	const treeChildrenByKey = new Map<string, string[]>();
	let indexPageKey: string | undefined;

	if (mocTree) {
		if (mocTree.indexPage) {
			const idxPage = resolvePageSelector(snapshot, mocTree.indexPage);
			if (idxPage) {
				indexPageKey = idxPage.pathKey;
				registeredMocKeys.add(idxPage.pathKey);
			}
		}
		const nodeToPathKey = new Map<string, string>();
		for (const [nodeKey, display] of mocTree.allNodes.entries()) {
			const resolved = resolvePageSelector(snapshot, display);
			if (resolved) {
				nodeToPathKey.set(nodeKey, resolved.pathKey);
				registeredMocKeys.add(resolved.pathKey);
			}
		}
		for (const [parentNodeKey, childNodeKeys] of mocTree.childrenOf.entries()) {
			const parentPathKey = nodeToPathKey.get(parentNodeKey);
			if (!parentPathKey) {
				continue;
			}
			const mappedChildren: string[] = [];
			for (const childNodeKey of childNodeKeys) {
				const childPathKey = nodeToPathKey.get(childNodeKey);
				if (childPathKey && childPathKey !== parentPathKey && !mappedChildren.includes(childPathKey)) {
					mappedChildren.push(childPathKey);
				}
			}
			if (mappedChildren.length > 0) {
				treeChildrenByKey.set(parentPathKey, mappedChildren);
			}
		}
	}

	const entriesByMoc = new Map<string, MocEntry[]>();
	const mocsOfPage = new Map<string, MocMembership[]>();

	for (const mocPathKey of registeredMocKeys) {
		const page = snapshot.pagesByKey.get(mocPathKey);
		if (!page) {
			continue;
		}
		const entries = extractMocEntries(page, snapshot, registeredMocKeys, treeChildrenByKey.get(mocPathKey));
		entriesByMoc.set(mocPathKey, entries);

		for (const entry of entries) {
			if (!entry.targetPathKey) {
				continue;
			}
			let list = mocsOfPage.get(entry.targetPathKey);
			if (!list) {
				list = [];
				mocsOfPage.set(entry.targetPathKey, list);
			}
			if (!list.some((item) => item.mocPathKey === mocPathKey)) {
				list.push({
					mocName: page.pageName,
					mocPathKey,
					sectionPath: entry.sectionPath,
					viaTreeMount: entry.viaTreeMount,
				});
			}
		}
	}

	return { registeredMocKeys, entriesByMoc, mocsOfPage, indexPageKey };
}

/** 从单个目录页提取并去重合并条目（支持正文出链 ∪ `moc-tree.md` 缩进子项边）。 */
export function extractMocEntries(
	page: SnapshotPage,
	snapshot: GraphLinkSnapshot,
	registeredMocKeys: ReadonlySet<string>,
	treeChildKeys?: readonly string[],
): MocEntry[] {
	const dedup = new Map<string, MocEntry>();

	for (const link of page.signals.wikiLinks) {
		const targetPathKey = snapshot.pageNameMap.get(link.targetKey);
		if (targetPathKey === page.pathKey) {
			continue;
		}
		const dedupKey = targetPathKey ? `p:${targetPathKey}` : `c:${link.targetKey}`;
		const rawAncestors =
			link.blockIndex >= 0
				? buildBlockAncestorTitles(page.parsed, link.blockIndex, { stripHeading: true })
				: [];
		const cleanedAncestors = rawAncestors.map(cleanBreadcrumbText).filter((s) => s.length > 0);
		const sectionPath = cleanedAncestors.join(' › ');
		const parentSection = cleanedAncestors[cleanedAncestors.length - 1] ?? '';
		const parentBlockIndex =
			link.blockIndex >= 0 ? (page.parsed.blocks[link.blockIndex]?.parent ?? -1) : -1;

		const existing = dedup.get(dedupKey);
		if (existing) {
			if (link.note && !existing.notes.includes(link.note)) {
				existing.notes.push(link.note);
			}
			continue;
		}

		const targetPage = targetPathKey ? snapshot.pagesByKey.get(targetPathKey) : undefined;
		dedup.set(dedupKey, {
			targetPathKey,
			conceptKey: targetPathKey ? undefined : link.targetKey,
			label: targetPage?.pageName ?? snapshot.ghostConcepts.get(link.targetKey) ?? link.targetName,
			mocPathKey: page.pathKey,
			sectionPath,
			parentSection,
			notes: link.note ? [link.note] : [],
			blockIndex: link.blockIndex,
			parentBlockIndex,
			viaTreeMount: false,
			isRegisteredMoc: targetPathKey ? registeredMocKeys.has(targetPathKey) : false,
		});
	}

	for (const childPathKey of treeChildKeys ?? []) {
		const dedupKey = `p:${childPathKey}`;
		if (dedup.has(dedupKey)) {
			continue;
		}
		const childPage = snapshot.pagesByKey.get(childPathKey);
		if (!childPage) {
			continue;
		}
		dedup.set(dedupKey, {
			targetPathKey: childPathKey,
			label: childPage.pageName,
			mocPathKey: page.pathKey,
			sectionPath: '',
			parentSection: '',
			notes: [],
			blockIndex: -1,
			parentBlockIndex: -1,
			viaTreeMount: true,
			isRegisteredMoc: registeredMocKeys.has(childPathKey),
		});
	}

	return [...dedup.values()];
}

/** 沿白名单递归遍历目录树（`onStack` 防环，总节点上限 `500`，`maxMocDepth: 1` = 仅起点页自身）。 */
export function traverseMoc(
	snapshot: GraphLinkSnapshot,
	mocIndex: MocIndex,
	startPathKey: string,
	maxMocDepth = 3,
	nodeBudget = MOC_NODE_BUDGET,
): { items: MocTraversedItem[]; budgetHit: boolean } {
	const clampedDepth = Math.max(1, Math.min(Math.trunc(maxMocDepth), 5));
	const startPage = snapshot.pagesByKey.get(startPathKey);
	if (!startPage) {
		return { items: [], budgetHit: false };
	}

	const merged = new Map<string, MocTraversedItem>();
	let visitedNodes = 0;
	let budgetHit = false;

	const getEntries = (pathKey: string): MocEntry[] => {
		const cached = mocIndex.entriesByMoc.get(pathKey);
		if (cached) {
			return cached;
		}
		const page = snapshot.pagesByKey.get(pathKey);
		return page ? extractMocEntries(page, snapshot, mocIndex.registeredMocKeys) : [];
	};

	const dfs = (
		mocPathKey: string,
		depth: number,
		ancestorMocs: string[],
		onStack: Set<string>,
	): void => {
		if (budgetHit) {
			return;
		}
		for (const entry of getEntries(mocPathKey)) {
			if (visitedNodes >= nodeBudget) {
				budgetHit = true;
				return;
			}
			visitedNodes += 1;

			const mergeKey = entry.targetPathKey ? `p:${entry.targetPathKey}` : `c:${entry.conceptKey}`;
			const existing = merged.get(mergeKey);
			if (existing) {
				existing.alsoAtCount += 1;
				if (depth < existing.depth) {
					existing.depth = depth;
					existing.entry = entry;
					existing.ancestorMocs = ancestorMocs;
					existing.viaTreeMount = entry.viaTreeMount;
				}
			} else {
				merged.set(mergeKey, {
					entry,
					ancestorMocs,
					depth,
					alsoAtCount: 0,
					viaTreeMount: entry.viaTreeMount,
				});
			}

			if (
				entry.targetPathKey &&
				mocIndex.registeredMocKeys.has(entry.targetPathKey) &&
				depth < clampedDepth &&
				!onStack.has(entry.targetPathKey)
			) {
				const childPage = snapshot.pagesByKey.get(entry.targetPathKey);
				if (childPage) {
					onStack.add(entry.targetPathKey);
					dfs(entry.targetPathKey, depth + 1, [...ancestorMocs, childPage.pageName], onStack);
					onStack.delete(entry.targetPathKey);
				}
			}
		}
	};

	dfs(startPathKey, 1, [startPage.pageName], new Set([startPathKey]));
	return { items: [...merged.values()], budgetHit };
}
