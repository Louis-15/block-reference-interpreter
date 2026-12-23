/**
 * 目录页（MOC）骨架生成、同节兄弟降权与 5 档分层打分（零 `vscode` 依赖）。
 *
 * 独立自 `mocIndex.ts`，保持单文件简洁易读。
 */

import { extractMocEntries, type MocIndex, type MocTraversedItem } from './mocIndex';
import type { GraphLinkSnapshot } from './noteLinks';

/** 目录骨架中的单个章节分组。 */
export interface MocSkeletonSection {
	/** 一级章节名（清洗后）；无父小节时为 `（顶层）`。 */
	title: string;
	/** 该章节下直属有效实体条目数。 */
	validNoteCount: number;
	/** 该章节下概念桥梁条目数。 */
	conceptCount: number;
	/** 下挂的已登记子目录页名称与各自有效条目数。 */
	subMocs: Array<{ name: string; validNoteCount: number; pathKey: string }>;
}

/** 生成目录页的精简骨架（一级章节 + 下挂已登记子目录 + 有效条目数）。 */
export function buildMocSkeleton(
	snapshot: GraphLinkSnapshot,
	mocIndex: MocIndex,
	mocPathKey: string,
): MocSkeletonSection[] {
	const page = snapshot.pagesByKey.get(mocPathKey);
	if (!page) {
		return [];
	}
	const entries =
		mocIndex.entriesByMoc.get(mocPathKey) ??
		extractMocEntries(page, snapshot, mocIndex.registeredMocKeys);

	// 先收集所有已经作为一级章节标题出现的名称；若某个顶格 `[[页面]]` 自身就是
	// 下面挂着子项的章节标题（如 `索引.md` 里的 `- [[恐惧]]`），就不再重复计入 `（顶层）`。
	const sectionTitles = new Set<string>();
	for (const entry of entries) {
		const topSection = entry.sectionPath.split(' › ')[0]?.trim();
		if (topSection) {
			sectionTitles.add(topSection.toLowerCase());
		}
	}

	const sectionMap = new Map<string, MocSkeletonSection>();
	for (const entry of entries) {
		const rawTop = entry.sectionPath.split(' › ')[0]?.trim();
		if (!rawTop && sectionTitles.has(entry.label.toLowerCase())) {
			continue;
		}
		const topSection = rawTop || '（顶层）';
		let section = sectionMap.get(topSection);
		if (!section) {
			section = { title: topSection, validNoteCount: 0, conceptCount: 0, subMocs: [] };
			sectionMap.set(topSection, section);
		}
		if (entry.conceptKey) {
			section.conceptCount += 1;
			continue;
		}
		if (!entry.targetPathKey) {
			continue;
		}
		const targetPage = snapshot.pagesByKey.get(entry.targetPathKey);
		if (targetPage?.isValidNote) {
			section.validNoteCount += 1;
		}
		if (entry.isRegisteredMoc && targetPage) {
			const subEntries = mocIndex.entriesByMoc.get(entry.targetPathKey) ?? [];
			const subValidCount = subEntries.filter((sub) => {
				if (!sub.targetPathKey) {
					return false;
				}
				return snapshot.pagesByKey.get(sub.targetPathKey)?.isValidNote ?? false;
			}).length;
			section.subMocs.push({
				name: targetPage.pageName,
				validNoteCount: subValidCount,
				pathKey: entry.targetPathKey,
			});
		}
	}

	return [...sectionMap.values()];
}

/**
 * 计算与目标页在已登记目录页中的「同节兄弟」得分（直接父块相同或同行共现，按小节大小降权）。
 */
export function computeMocSiblingScores(
	mocIndex: MocIndex,
	targetPathKey: string,
): Map<string, { score: number; reason: string }> {
	const result = new Map<string, { score: number; reason: string }>();

	for (const entries of mocIndex.entriesByMoc.values()) {
		const targetEntries = entries.filter((e) => e.targetPathKey === targetPathKey);
		if (targetEntries.length === 0) {
			continue;
		}
		for (const te of targetEntries) {
			const siblings = entries.filter(
				(e) =>
					e.targetPathKey &&
					e.targetPathKey !== targetPathKey &&
					((te.parentBlockIndex >= 0 && e.parentBlockIndex === te.parentBlockIndex) ||
						(te.blockIndex >= 0 && e.blockIndex === te.blockIndex)),
			);
			if (siblings.length === 0) {
				continue;
			}
			// 小节越大权重越低，避免 50 项大平铺小节掩盖小而精的兄弟组。
			const weight = Math.max(10, Math.round(40 / Math.log2(siblings.length + 2)));
			for (const sib of siblings) {
				const key = sib.targetPathKey!;
				const prev = result.get(key);
				if (!prev || weight > prev.score) {
					result.set(key, {
						score: weight,
						reason: te.sectionPath ? `同节兄弟: ${te.sectionPath}` : '同目录页并列',
					});
				}
			}
		}
	}

	return result;
}

/**
 * `inMoc + query` 5 档分层打分（每个查询词只取该笔记命中的最高档位相加，防同分刷屏）。
 *
 * 1. 笔记标题/页面名：精确 100 / 包含 80
 * 2. 目录页行内备注：65
 * 3. 直接父小节标题：50
 * 4. 上层祖先目录名：25
 * 5. 笔记正文（由调用方传入 `bodyMatchesTerm` 回调判定）：15
 */
export function scoreMocTraversedItem(
	item: MocTraversedItem,
	terms: readonly string[],
	bodyMatchesTerm: (term: string) => boolean,
): { score: number; matchedTerms: number; hitTier: number; isOnlyAncestorHit: boolean } {
	const labelLower = item.entry.label.toLowerCase();
	const notesLower = item.entry.notes.join(' ').toLowerCase();
	const parentLower = item.entry.parentSection.toLowerCase();
	const ancestorLower = `${item.entry.sectionPath} ${item.ancestorMocs.join(' ')}`.toLowerCase();

	let total = 0;
	let matchedTerms = 0;
	let bestTier = 99;
	let onlyAncestor = true;

	for (const term of terms) {
		if (labelLower === term) {
			total += 100;
			matchedTerms += 1;
			bestTier = Math.min(bestTier, 1);
			onlyAncestor = false;
		} else if (labelLower.includes(term)) {
			total += 80;
			matchedTerms += 1;
			bestTier = Math.min(bestTier, 1);
			onlyAncestor = false;
		} else if (notesLower.includes(term)) {
			total += 65;
			matchedTerms += 1;
			bestTier = Math.min(bestTier, 2);
			onlyAncestor = false;
		} else if (parentLower.includes(term)) {
			total += 50;
			matchedTerms += 1;
			bestTier = Math.min(bestTier, 3);
			onlyAncestor = false;
		} else if (ancestorLower.includes(term)) {
			total += 25;
			matchedTerms += 1;
			bestTier = Math.min(bestTier, 4);
		} else if (bodyMatchesTerm(term)) {
			total += 15;
			matchedTerms += 1;
			bestTier = Math.min(bestTier, 5);
			onlyAncestor = false;
		}
	}

	return {
		score: total,
		matchedTerms,
		hitTier: bestTier,
		isOnlyAncestorHit: matchedTerms > 0 && onlyAncestor,
	};
}
