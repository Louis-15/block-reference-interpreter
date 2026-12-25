/**
 * 跨笔记检索打分、标签展开、关联信号计算与主题页预览（零 `vscode` 依赖）。
 */

import { normalizePropertyKey } from './hiddenProperties';
import { computeMocSiblingScores, type MocIndex } from './mocIndex';
import { cleanBreadcrumbText, type ConceptBridgeInfo, type GraphLinkSnapshot, type SnapshotPage } from './noteLinks';
import { collectDescendants, type OutlineListTree } from './outlineListTree';
import { toTagKey } from './pageTags';

/** 提取同名主题页首个非空有效块文本（截断至 ~120 字）。 */
export function extractTagPagePreview(page: SnapshotPage, maxChars = 120): string | undefined {
	for (const block of page.parsed.blocks) {
		const raw = block.ownLines[0] ?? '';
		const cleaned = cleanBreadcrumbText(raw.replace(/^[ \t]*-[ \t]*/, '').replace(/^#{1,6}[ \t]+/, ''));
		if (cleaned) {
			return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
		}
	}
	return undefined;
}

/** 计算某个标签的相近建议（无匹配时给 AI 提示）。 */
export function suggestTags(
	queryTag: string,
	availableTags: readonly string[],
	limit = 5,
): string[] {
	const key = toTagKey(queryTag);
	if (!key) {
		return [];
	}
	return availableTags
		.map((tag) => {
			const tKey = toTagKey(tag);
			let score = 0;
			if (tKey.includes(key) || key.includes(tKey)) {
				score = 50;
			} else {
				for (const ch of key) {
					if (tKey.includes(ch)) {
						score += 1;
					}
				}
			}
			return { tag, score };
		})
		.filter((item) => item.score > 0)
		.sort((a, b) => b.score - a.score || a.tag.localeCompare(b.tag, 'zh-CN'))
		.slice(0, limit)
		.map((item) => item.tag);
}

/** 切分查询词：空格分隔短词，小写化去重。 */
export function splitQueryTerms(query?: string): string[] {
	if (!query) {
		return [];
	}
	const seen = new Set<string>();
	const terms: string[] = [];
	for (const raw of query.trim().split(/\s+/)) {
		const term = raw.toLowerCase();
		if (term && !seen.has(term)) {
			seen.add(term);
			terms.push(term);
		}
	}
	return terms;
}

/** 读取过滤隐藏属性与高亮标记后的块文本（用于正文打分）。 */
export function getCleanBodyBlocks(page: SnapshotPage, hiddenSet: ReadonlySet<string>): string[] {
	const blocks: string[] = [];
	for (const block of page.parsed.blocks) {
		const lines: string[] = [];
		for (const line of block.ownLines) {
			const propMatch = /^\s*([A-Za-z0-9_./-]+)::(?:\s|$)/.exec(line);
			if (propMatch && propMatch[1] && hiddenSet.has(normalizePropertyKey(propMatch[1]))) {
				continue;
			}
			const cleaned = cleanBreadcrumbText(line);
			if (cleaned) {
				lines.push(cleaned.toLowerCase());
			}
		}
		if (lines.length > 0) {
			blocks.push(lines.join(' '));
		}
	}
	return blocks;
}

/**
 * 普通 `query` 同区共现分层打分（每篇只取最高命中处，绝不按词频累加防长笔记霸榜）。
 */
export function scorePageQuery(
	page: SnapshotPage,
	terms: readonly string[],
	includeContent: boolean,
	hiddenSet: ReadonlySet<string>,
): { score: number; matchedTerms: string[]; missingTerms: string[]; reason?: string } {
	const nameLower = page.pageName.toLowerCase();
	const tagsLower = page.signals.tags.join(' ').toLowerCase();
	const matched = new Set<string>();

	if (terms.every((t) => nameLower.includes(t))) {
		const joined = terms.join(' ');
		const score = nameLower === joined ? 100 : nameLower.startsWith(joined) ? 80 : 60;
		return { score, matchedTerms: [...terms], missingTerms: [], reason: '标题命中' };
	}

	if (terms.every((t) => tagsLower.includes(t))) {
		return { score: 55, matchedTerms: [...terms], missingTerms: [], reason: '标签命中' };
	}

	let bestBlockScore = 0;
	let bestReason = '';
	const blocks = includeContent ? getCleanBodyBlocks(page, hiddenSet) : [];
	if (includeContent) {
		for (let i = 0; i < page.parsed.blocks.length; i++) {
			const block = page.parsed.blocks[i];
			const text = blocks[i];
			if (!block || !text) {
				continue;
			}
			if (terms.every((t) => text.includes(t))) {
				const isHeading = /^\s*(?:-\s+)?#{1,6}[ \t]+/.test(block.ownLines[0] ?? '');
				const cand = isHeading ? 50 : 35;
				if (cand > bestBlockScore) {
					bestBlockScore = cand;
					bestReason = isHeading ? '同标题块命中' : '同块共现';
				}
			}
		}
	}

	let bestPartialScore = 0;
	for (const term of terms) {
		let termScore = 0;
		if (nameLower === term) {
			termScore = 100;
		} else if (nameLower.includes(term)) {
			termScore = 80;
		} else if (tagsLower.includes(term)) {
			termScore = 55;
		} else if (includeContent) {
			for (let i = 0; i < page.parsed.blocks.length; i++) {
				const block = page.parsed.blocks[i];
				const text = blocks[i];
				if (!block || !text || !text.includes(term)) {
					continue;
				}
				const isHeading = /^\s*(?:-\s+)?#{1,6}[ \t]+/.test(block.ownLines[0] ?? '');
				const cand = isHeading ? 50 : 15;
				if (cand > termScore) {
					termScore = cand;
				}
			}
		}
		if (termScore > 0) {
			matched.add(term);
			if (termScore > bestPartialScore) {
				bestPartialScore = termScore;
			}
		}
	}

	const matchedTerms = [...matched];
	const missingTerms = terms.filter((t) => !matched.has(t));
	if (missingTerms.length > 0) {
		// 命中词数优先（每多命中 1 词 +200），同词数时按最高命中位置区分相关性，
		// 避免所有 1/N 部分命中全部同分退化成文件名字典序。
		return {
			score: matchedTerms.length * 200 + bestPartialScore,
			matchedTerms,
			missingTerms,
		};
	}
	if (bestBlockScore > 0) {
		return { score: bestBlockScore, matchedTerms, missingTerms: [], reason: bestReason };
	}
	const hitNameOrTag = terms.some((t) => nameLower.includes(t) || tagsLower.includes(t));
	return {
		score: hitNameOrTag ? 22 : 12,
		matchedTerms,
		missingTerms: [],
		reason: hitNameOrTag ? '跨区组合命中' : '分散正文命中',
	};
}

/** 根据 `tags` 与 `includeChildren` 构建匹配分组。 */
export function buildTagMatcher(
	rawTags: readonly string[],
	includeChildren: boolean,
	tagTree?: OutlineListTree,
): { expandedGroups: Array<Set<string>>; requestedKeys: Set<string> } {
	const requestedKeys = new Set<string>();
	const expandedGroups: Array<Set<string>> = [];
	for (const raw of rawTags) {
		const key = toTagKey(raw);
		if (!key) {
			continue;
		}
		requestedKeys.add(key);
		const group = new Set<string>([key]);
		if (includeChildren && tagTree) {
			for (const desc of collectDescendants(tagTree, key)) {
				group.add(desc);
			}
		}
		expandedGroups.push(group);
	}
	return { expandedGroups, requestedKeys };
}

/** 判定单页是否命中展开后的标签分组。 */
export function pageMatchesTags(
	page: SnapshotPage,
	expandedGroups: readonly ReadonlySet<string>[],
	tagMode: 'all' | 'any',
): boolean {
	if (expandedGroups.length === 0) {
		return true;
	}
	const pageKeys = new Set(page.signals.tags.map(toTagKey));
	if (tagMode === 'any') {
		return expandedGroups.some((group) => [...group].some((k) => pageKeys.has(k)));
	}
	return expandedGroups.every((group) => [...group].some((k) => pageKeys.has(k)));
}

/** 判定某个概念桥梁在当前 `mocIndex` 下是否有效（排除已登记的 MOC 目录页，防误把短目录页当概念桥）。 */
export function isActiveConceptBridge(bridge: ConceptBridgeInfo, mocIndex: MocIndex): boolean {
	return !bridge.pathKey || !mocIndex.registeredMocKeys.has(bridge.pathKey);
}

/** 查询某个实体页是否为活跃概念桥梁。 */
export function getPageActiveConceptBridge(
	snapshot: GraphLinkSnapshot,
	mocIndex: MocIndex,
	pathKey: string,
): ConceptBridgeInfo | undefined {
	const bridgeKey = snapshot.pageToConceptBridgeKey.get(pathKey);
	if (!bridgeKey) {
		return undefined;
	}
	const info = snapshot.conceptBridges.get(bridgeKey);
	if (!info || !isActiveConceptBridge(info, mocIndex)) {
		return undefined;
	}
	return info;
}

/** 计算与实体页关联的 6 类信号得分（自动排除自身）。 */
export function computeRelatedScores(
	snapshot: GraphLinkSnapshot,
	mocIndex: MocIndex,
	source: SnapshotPage,
	sourceIsConceptBridge = false,
): Map<string, { score: number; reasons: string[] }> {
	const scores = new Map<string, { score: number; reasons: string[] }>();
	const add = (pathKey: string, delta: number, reason: string): void => {
		if (pathKey === source.pathKey) {
			return;
		}
		let entry = scores.get(pathKey);
		if (!entry) {
			entry = { score: 0, reasons: [] };
			scores.set(pathKey, entry);
		}
		entry.score += delta;
		if (!entry.reasons.includes(reason)) {
			entry.reasons.push(reason);
		}
	};

	// 若目标页自身是概念桥梁（空页或少量正文高引用页），显著提升直接引用它的入链权重，
	// 确保真正引用该概念的笔记稳稳置顶，不被同标签的大量无关页面淹没。
	const outSet = snapshot.outLinks.get(source.pathKey) ?? new Set<string>();
	const inSet = snapshot.inLinks.get(source.pathKey) ?? new Set<string>();
	for (const target of outSet) {
		const isMutual = inSet.has(target);
		add(
			target,
			isMutual ? (sourceIsConceptBridge ? 180 : 120) : 45,
			isMutual ? '双向互链' : '出链',
		);
	}
	for (const src of inSet) {
		if (!outSet.has(src)) {
			add(src, sourceIsConceptBridge ? 160 : 45, '入链');
		}
	}

	for (const target of snapshot.pageRefOut.get(source.pathKey) ?? []) {
		add(target, 90, '跨页块引用');
	}
	for (const src of snapshot.pageRefIn.get(source.pathKey) ?? []) {
		add(src, sourceIsConceptBridge ? 140 : 90, '被跨页块引用');
	}

	for (const [sibKey, info] of computeMocSiblingScores(mocIndex, source.pathKey).entries()) {
		add(sibKey, 50 + info.score, info.reason);
	}

	const sourceTagKeys = new Set(source.signals.tags.map(toTagKey));
	if (sourceTagKeys.size > 0) {
		const tagFreq = new Map<string, number>();
		for (const page of snapshot.pagesByKey.values()) {
			if (!page.isValidNote) {
				continue;
			}
			for (const tag of page.signals.tags) {
				const key = toTagKey(tag);
				tagFreq.set(key, (tagFreq.get(key) ?? 0) + 1);
			}
		}
		for (const page of snapshot.pagesByKey.values()) {
			if (!page.isValidNote || page.pathKey === source.pathKey) {
				continue;
			}
			for (const tag of page.signals.tags) {
				const key = toTagKey(tag);
				if (sourceTagKeys.has(key)) {
					const rarity = Math.max(4, Math.round(35 / Math.log2((tagFreq.get(key) ?? 1) + 2)));
					add(page.pathKey, rarity, `共享标签: ${tag}`);
				}
			}
		}
	}

	const sourceBridges = snapshot.pageConceptBridges.get(source.pathKey);
	if (sourceBridges && sourceBridges.size > 0) {
		for (const bridgeKey of sourceBridges) {
			const bridge = snapshot.conceptBridges.get(bridgeKey);
			const owners = snapshot.conceptBridgeInLinks.get(bridgeKey);
			if (!bridge || !isActiveConceptBridge(bridge, mocIndex) || !owners || owners.size <= 1) {
				continue;
			}
			const rarity = Math.max(4, Math.round(32 / Math.log2(owners.size + 1)));
			for (const ownerKey of owners) {
				if (ownerKey !== source.pathKey) {
					add(ownerKey, rarity, `共享概念桥: [[${bridge.display}]]`);
				}
			}
		}
	}

	return scores;
}
