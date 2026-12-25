/**
 * `#noteFind` 的目录树（`inMoc`）检索与跨领域关联子流程（零 `vscode` 依赖）。
 *
 * 独立自 `noteSearch.ts`：保持每个文件稳稳控制在 300 行以内。
 */

import { buildMocSkeleton, scoreMocTraversedItem, traverseMoc, type MocIndex } from './mocIndex';
import { resolvePageSelector, type GraphLinkSnapshot, type SnapshotPage } from './noteLinks';
import {
	computeRelatedScores,
	getCleanBodyBlocks,
	getPageActiveConceptBridge,
	scorePageQuery,
} from './noteSearchScoring';
import type { NoteFindHit, NoteFindResult } from './noteSearchTypes';

/** 执行 `inMoc` 分支（骨架 / `relatedTo + inMoc` 交集 / 5 档分层打分）。 */
export function runMocSearch(
	snapshot: GraphLinkSnapshot,
	mocIndex: MocIndex,
	params: {
		inMoc: string;
		relatedTo?: string;
		terms: readonly string[];
		rawTags: readonly string[];
		maxMocDepth: number;
		includeContent: boolean;
		limit: number;
		hiddenSet: ReadonlySet<string>;
		tagFilter: (page: SnapshotPage) => boolean;
	},
): NoteFindResult {
	const { inMoc, relatedTo, terms, rawTags, maxMocDepth, includeContent, limit, hiddenSet, tagFilter } = params;
	const mocPage = resolvePageSelector(snapshot, inMoc);
	if (!mocPage) {
		return {
			mode: 'error',
			errorMessage: `目录页 "${inMoc}" 在当前图谱中不存在。`,
			hits: [],
		};
	}

	if (terms.length === 0 && rawTags.length === 0 && !relatedTo) {
		return {
			mode: 'skeleton',
			mocName: mocPage.pageName,
			skeleton: buildMocSkeleton(snapshot, mocIndex, mocPage.pathKey),
			hits: [],
		};
	}

	const traversed = traverseMoc(snapshot, mocIndex, mocPage.pathKey, maxMocDepth);

	// 子分支 1a：`relatedTo + inMoc` 跨领域交集（< 3 条附骨架）。
	if (relatedTo) {
		const relPage = resolvePageSelector(snapshot, relatedTo);
		if (!relPage) {
			return {
				mode: 'error',
				errorMessage: `参考笔记 "${relatedTo}" 在当前图谱中不存在。`,
				hits: [],
			};
		}
		const relBridge = getPageActiveConceptBridge(snapshot, mocIndex, relPage.pathKey);
		const relScores = computeRelatedScores(snapshot, mocIndex, relPage, Boolean(relBridge));
		const hits: NoteFindHit[] = [];
		for (const item of traversed.items) {
			const pk = item.entry.targetPathKey;
			if (!pk || pk === relPage.pathKey) {
				continue;
			}
			const targetPage = snapshot.pagesByKey.get(pk);
			const rel = relScores.get(pk);
			if (!targetPage || !targetPage.isValidNote || !rel || !tagFilter(targetPage)) {
				continue;
			}
			const qScore = terms.length > 0 ? scorePageQuery(targetPage, terms, includeContent, hiddenSet) : undefined;
			if (qScore && qScore.missingTerms.length > 0) {
				continue;
			}
			hits.push({
				path: targetPage.path,
				pathKey: pk,
				pageName: targetPage.pageName,
				score: rel.score + (qScore?.score ?? 0),
				tags: targetPage.signals.tags,
				reasons: rel.reasons,
				viaTreeMount: item.viaTreeMount,
				alsoAtCount: item.alsoAtCount,
			});
		}
		hits.sort((a, b) => b.score - a.score || a.pageName.localeCompare(b.pageName, 'zh-CN'));
		return {
			mode: 'related',
			mocName: mocPage.pageName,
			targetLabel: relPage.pageName,
			directRelatedCount: hits.length,
			totalHitCount: hits.length,
			hits: hits.slice(0, limit),
			fallbackSkeleton: hits.length < 3 ? buildMocSkeleton(snapshot, mocIndex, mocPage.pathKey) : undefined,
			budgetHit: traversed.budgetHit,
			conceptBridge: relBridge
				? {
						status: relBridge.status,
						refCount: relBridge.refCount,
						bodyCharCount: relBridge.bodyCharCount,
					}
				: undefined,
		};
	}

	// 子分支 1b：`inMoc + query`（和/或 `tags`）5 档分层打分。
	const hits: NoteFindHit[] = [];
	let ancestorOnlyCount = 0;
	const originBodyMatched =
		terms.length > 0 && scorePageQuery(mocPage, terms, includeContent, hiddenSet).missingTerms.length === 0;

	for (const item of traversed.items) {
		if (item.entry.conceptKey) {
			if (terms.length > 0 && rawTags.length === 0 && terms.every((t) => item.entry.label.toLowerCase().includes(t))) {
				const refCount = snapshot.ghostConceptInLinks.get(item.entry.conceptKey)?.size ?? 0;
				hits.push({
					path: '',
					pathKey: `concept:${item.entry.conceptKey}`,
					pageName: `[[${item.entry.label}]]`,
					score: 70,
					tags: [],
					reasons: [`概念桥梁（未建页，${refCount} 篇引用）`],
					isConceptEntry: true,
					conceptRefCount: refCount,
				});
			}
			continue;
		}
		const pk = item.entry.targetPathKey!;
		const page = snapshot.pagesByKey.get(pk);
		if (!page || !page.isValidNote || !tagFilter(page)) {
			continue;
		}

		if (terms.length === 0) {
			hits.push({
				path: page.path,
				pathKey: pk,
				pageName: page.pageName,
				score: 100 - item.depth * 5,
				tags: page.signals.tags,
				reasons: item.entry.sectionPath ? [item.entry.sectionPath] : [mocPage.pageName],
				isRegisteredMoc: item.entry.isRegisteredMoc,
				mocEntryCount: mocIndex.entriesByMoc.get(pk)?.length,
				viaTreeMount: item.viaTreeMount,
				alsoAtCount: item.alsoAtCount,
			});
			continue;
		}

		const bodyBlocks = includeContent ? getCleanBodyBlocks(page, hiddenSet) : [];
		const scored = scoreMocTraversedItem(item, terms, (term) => bodyBlocks.some((b) => b.includes(term)));
		if (scored.matchedTerms < terms.length) {
			continue;
		}
		if (scored.isOnlyAncestorHit) {
			ancestorOnlyCount += 1;
		}
		const outCount = snapshot.outLinks.get(pk)?.size ?? 0;
		const hitBridge = getPageActiveConceptBridge(snapshot, mocIndex, pk);
		hits.push({
			path: page.path,
			pathKey: pk,
			pageName: page.pageName,
			score: scored.score + (item.entry.isRegisteredMoc ? 20 : 0),
			tags: page.signals.tags,
			reasons: item.entry.sectionPath ? [item.entry.sectionPath] : [mocPage.pageName],
			isRegisteredMoc: item.entry.isRegisteredMoc,
			mocEntryCount: mocIndex.entriesByMoc.get(pk)?.length,
			unregisteredHighOutlinkCount: !item.entry.isRegisteredMoc && outCount >= 15 ? outCount : undefined,
			viaTreeMount: item.viaTreeMount,
			alsoAtCount: item.alsoAtCount,
			conceptBridgeStatus: hitBridge?.status,
			conceptBridgeBodyChars: hitBridge?.bodyCharCount,
			conceptRefCount: hitBridge?.refCount,
		});
	}

	hits.sort((a, b) => b.score - a.score || a.pageName.localeCompare(b.pageName, 'zh-CN'));
	return {
		mode: 'search',
		mocName: mocPage.pageName,
		totalHitCount: hits.length,
		hits: hits.slice(0, limit),
		budgetHit: traversed.budgetHit,
		originBodyMatched,
		ancestorOnlyExtraCount: ancestorOnlyCount > limit ? ancestorOnlyCount - limit : undefined,
		queryTerms: [...terms],
		usedTags: [...rawTags],
	};
}
