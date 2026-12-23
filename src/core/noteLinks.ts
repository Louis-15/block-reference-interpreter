/**
 * 图谱级链接快照组装与统一页面选择器（零 `vscode` 依赖）。
 *
 * 复用 `noteSignals.ts` 的 `WeakMap` 单文件缓存，每次查询轻量合并 `index` 与已过滤的 `overrides`：
 * - 按 `normalizeGraphKey(fp)` 去重，防止 Windows 盘符大小写差异导致同页重复；
 * - 硬编码排除 `outline-assistant/` 配置目录；
 * - 同时建立实体页面边、跨页块引用边以及「概念桥梁（未建页 `[[概念]]`）」反链映射。
 */

import * as path from 'node:path';

import type { GraphIndex } from './graphIndex';
import { normalizeGraphKey } from './multiGraph';
import {
	getFileNoteSignals,
	isAssistantConfigPath,
	normalizePageKey,
	type FileNoteSignals,
} from './noteSignals';
import type { ParsedFile } from './types';

export {
	ASSISTANT_DIR_NAME,
	cleanBreadcrumbText,
	extractFileStem,
	getFileNoteSignals,
	isAssistantConfigPath,
	normalizePageKey,
	type FileNoteSignals,
	type WikiLinkOccurrence,
} from './noteSignals';

/** 单页解析后在快照中的完整条目。 */
export interface SnapshotPage {
	/** 原始文件路径（保留磁盘大小写）。 */
	path: string;
	/** `normalizeGraphKey(path)`，用于去重与比较。 */
	pathKey: string;
	/** 对应的 `ParsedFile`。 */
	parsed: ParsedFile;
	/** 缓存的单文件信号。 */
	signals: FileNoteSignals;
	/** 展示用页面名（优先 `title::`，其次文件短名）。 */
	pageName: string;
	/** 是否为有效非空内容笔记（非占位页且非系统页）。 */
	isValidNote: boolean;
}

/** 全图谱链接与概念桥梁快照。 */
export interface GraphLinkSnapshot {
	graphRoot: string;
	pagesByKey: Map<string, SnapshotPage>;
	pageNameMap: Map<string, string>;
	outLinks: Map<string, Set<string>>;
	inLinks: Map<string, Set<string>>;
	ghostConcepts: Map<string, string>;
	ghostConceptInLinks: Map<string, Set<string>>;
	pageGhostConcepts: Map<string, Set<string>>;
	pageRefOut: Map<string, Set<string>>;
	pageRefIn: Map<string, Set<string>>;
}

/** 往 `Map<string, Set<string>>` 添加一条边。 */
function addEdge(map: Map<string, Set<string>>, from: string, to: string): void {
	let set = map.get(from);
	if (!set) {
		set = new Set();
		map.set(from, set);
	}
	set.add(to);
}

/** 构建图谱链接与概念桥梁快照。 */
export function buildGraphLinkSnapshot(
	graphRoot: string,
	index: GraphIndex,
	overrides?: ReadonlyMap<string, ParsedFile>,
	filterFile?: (filePath: string) => boolean,
): GraphLinkSnapshot {
	const mergedFiles = new Map<string, ParsedFile>();

	for (const filePath of index.listFiles()) {
		if (isAssistantConfigPath(filePath, graphRoot)) {
			continue;
		}
		const parsed = index.getParsedFile(filePath);
		if (parsed) {
			mergedFiles.set(normalizeGraphKey(filePath), parsed);
		}
	}

	if (overrides) {
		for (const [filePath, parsed] of overrides.entries()) {
			if (isAssistantConfigPath(filePath, graphRoot)) {
				continue;
			}
			if (filterFile && !filterFile(filePath)) {
				continue;
			}
			mergedFiles.set(normalizeGraphKey(filePath), parsed);
		}
	}

	const pagesByKey = new Map<string, SnapshotPage>();
	const pageNameMap = new Map<string, string>();

	// 第一遍：登记所有实体页面与多种查找键（文件名、___/双向、title::、相对路径）。
	for (const [pathKey, parsed] of mergedFiles.entries()) {
		const signals = getFileNoteSignals(parsed);
		const pageName = signals.title || signals.fileStem;
		const page: SnapshotPage = {
			path: parsed.path,
			pathKey,
			parsed,
			signals,
			pageName,
			isValidNote: !signals.isPlaceholder && !signals.isSystemPage,
		};
		pagesByKey.set(pathKey, page);

		const stemKey = normalizePageKey(signals.fileStem);
		const rawBase = path.basename(parsed.path);
		const rawStemKey = (rawBase.toLowerCase().endsWith('.md') ? rawBase.slice(0, -3) : rawBase).toLowerCase();
		const relKey = path.relative(graphRoot, parsed.path).replace(/\\/g, '/').toLowerCase();

		if (!pageNameMap.has(stemKey)) {
			pageNameMap.set(stemKey, pathKey);
		}
		if (!pageNameMap.has(rawStemKey)) {
			pageNameMap.set(rawStemKey, pathKey);
		}
		if (signals.title) {
			const titleKey = normalizePageKey(signals.title);
			if (!pageNameMap.has(titleKey)) {
				pageNameMap.set(titleKey, pathKey);
			}
		}
		pageNameMap.set(relKey, pathKey);
		pageNameMap.set(pathKey, pathKey);
	}

	// 建立覆盖 overrides 后的 UUID → pathKey 反查表，保证跨页块引用边实时准确。
	const uuidOwners = new Map<string, Set<string>>();
	for (const [pathKey, page] of pagesByKey.entries()) {
		for (const uuid of page.parsed.blocksById.keys()) {
			addEdge(uuidOwners, uuid.toLowerCase(), pathKey);
		}
	}

	const outLinks = new Map<string, Set<string>>();
	const inLinks = new Map<string, Set<string>>();
	const ghostConcepts = new Map<string, string>();
	const ghostConceptInLinks = new Map<string, Set<string>>();
	const pageGhostConcepts = new Map<string, Set<string>>();
	const pageRefOut = new Map<string, Set<string>>();
	const pageRefIn = new Map<string, Set<string>>();

	// 第二遍：构建页面出/入链、概念桥梁反链与跨页块引用边。
	for (const [sourceKey, page] of pagesByKey.entries()) {
		for (const link of page.signals.wikiLinks) {
			const targetPathKey = pageNameMap.get(link.targetKey);
			if (targetPathKey) {
				if (targetPathKey !== sourceKey) {
					addEdge(outLinks, sourceKey, targetPathKey);
					addEdge(inLinks, targetPathKey, sourceKey);
				}
			} else {
				if (!ghostConcepts.has(link.targetKey)) {
					ghostConcepts.set(link.targetKey, link.targetName);
				}
				addEdge(ghostConceptInLinks, link.targetKey, sourceKey);
				addEdge(pageGhostConcepts, sourceKey, link.targetKey);
			}
		}

		for (const uuid of page.signals.refUuids) {
			const owners = uuidOwners.get(uuid);
			if (!owners) {
				continue;
			}
			for (const targetKey of owners) {
				if (targetKey !== sourceKey) {
					addEdge(pageRefOut, sourceKey, targetKey);
					addEdge(pageRefIn, targetKey, sourceKey);
				}
			}
		}
	}

	return {
		graphRoot,
		pagesByKey,
		pageNameMap,
		outLinks,
		inLinks,
		ghostConcepts,
		ghostConceptInLinks,
		pageGhostConcepts,
		pageRefOut,
		pageRefIn,
	};
}

/** 统一页面选择器：兼容短名、`___`↔`/`、相对路径、绝对路径、`title::` 与 ASCII 大小写。 */
export function resolvePageSelector(
	snapshot: GraphLinkSnapshot,
	selector: string,
): SnapshotPage | undefined {
	const trimmed = selector.trim().replace(/^["']+|["']+$/g, '');
	if (!trimmed) {
		return undefined;
	}
	const unwrapped =
		trimmed.startsWith('[[') && trimmed.endsWith(']]') && trimmed.length > 4
			? trimmed.slice(2, -2).trim()
			: trimmed;

	const key = normalizePageKey(unwrapped);
	const direct = snapshot.pageNameMap.get(key);
	if (direct) {
		return snapshot.pagesByKey.get(direct);
	}

	const absKey = normalizeGraphKey(
		path.isAbsolute(unwrapped) ? unwrapped : path.join(snapshot.graphRoot, unwrapped),
	);
	const byAbs = snapshot.pagesByKey.get(absKey);
	if (byAbs) {
		return byAbs;
	}

	if (!key.endsWith('.md')) {
		const inPages = snapshot.pageNameMap.get(`pages/${key}.md`);
		if (inPages) {
			return snapshot.pagesByKey.get(inPages);
		}
	}
	return undefined;
}
