/**
 * 跨笔记检索核心编排（零 `vscode` 依赖，纯数据计算不拼展示文案）。
 *
 * - 类型定义：`noteSearchTypes.ts`
 * - 打分与关联信号：`noteSearchScoring.ts`
 * - 目录树（`inMoc`）检索：`noteSearchMoc.ts`
 */

import { DEFAULT_HIDDEN_PROPERTIES, buildHiddenPropertySet } from './hiddenProperties';
import { buildMocIndex } from './mocIndex';
import { resolvePageSelector, type GraphLinkSnapshot, type SnapshotPage } from './noteLinks';
import { runMocSearch } from './noteSearchMoc';
import {
	buildTagMatcher,
	computeRelatedScores,
	extractTagPagePreview,
	getPageActiveConceptBridge,
	isActiveConceptBridge,
	pageMatchesTags,
	scorePageQuery,
	splitQueryTerms,
	suggestTags,
} from './noteSearchScoring';
import type {
	ConceptBridgeHint,
	NoteFindHit,
	NoteFindQuery,
	NoteFindResult,
	TagListResult,
} from './noteSearchTypes';
import type { OutlineListTree } from './outlineListTree';
import { toTagKey } from './pageTags';
import { auditMocTree, auditTags } from './tagLint';

export { extractTagPagePreview, suggestTags } from './noteSearchScoring';
export type {
	ConceptBridgeHint,
	NoteFindHit,
	NoteFindQuery,
	NoteFindResult,
	TagListResult,
} from './noteSearchTypes';

/** 生成 `#tagList` 单图谱数据。 */
export function listTags(
	graphName: string,
	snapshot: GraphLinkSnapshot,
	tagTree?: OutlineListTree,
	mocTree?: OutlineListTree,
	includeIssues = false,
): TagListResult {
	const validPages = [...snapshot.pagesByKey.values()].filter((p) => p.isValidNote);
	const taggedNoteCount = validPages.filter((p) => p.signals.tags.length > 0).length;
	const tagCounts = new Map<string, { display: string; count: number; pageStatus: 'ok' | 'missing' | 'placeholder' }>();

	const ensureTag = (raw: string) => {
		const key = toTagKey(raw);
		let bucket = tagCounts.get(key);
		if (!bucket) {
			const display = tagTree?.allNodes.get(key) ?? raw;
			const target = resolvePageSelector(snapshot, display);
			const pageStatus: 'ok' | 'missing' | 'placeholder' = !target
				? 'missing'
				: target.signals.isPlaceholder
					? 'placeholder'
					: 'ok';
			bucket = { display, count: 0, pageStatus };
			tagCounts.set(key, bucket);
		}
		return bucket;
	};

	for (const display of tagTree?.allNodes.values() ?? []) {
		ensureTag(display);
	}
	for (const page of validPages) {
		for (const tag of page.signals.tags) {
			ensureTag(tag).count += 1;
		}
	}

	const mocIndex = buildMocIndex(snapshot, mocTree);
	const mocCounts = new Map<string, { display: string; validCount: number; isIndex: boolean }>();
	for (const pathKey of mocIndex.registeredMocKeys) {
		const page = snapshot.pagesByKey.get(pathKey);
		if (!page) {
			continue;
		}
		const entries = mocIndex.entriesByMoc.get(pathKey) ?? [];
		const validCount = entries.filter(
			(e) => e.targetPathKey && snapshot.pagesByKey.get(e.targetPathKey)?.isValidNote,
		).length;
		mocCounts.set(pathKey, {
			display: page.pageName,
			validCount,
			isIndex: pathKey === mocIndex.indexPageKey,
		});
	}

	return {
		graphName,
		validNoteCount: validPages.length,
		taggedNoteCount,
		hasTagTree: (tagTree?.allNodes.size ?? 0) > 0,
		hasMocTree: (mocTree?.allNodes.size ?? 0) > 0 || Boolean(mocTree?.indexPage),
		tagTree,
		mocTree,
		tagCounts,
		mocCounts,
		tagAudit: includeIssues
			? auditTags(
					validPages.map((p) => ({ displayPath: p.pageName, tags: p.signals.tags })),
					tagTree,
				)
			: undefined,
		mocAudit: includeIssues
			? auditMocTree(mocTree, (name) => resolvePageSelector(snapshot, name) !== undefined)
			: undefined,
	};
}

/** 在单个图谱内执行 `#noteFind`（严格遵守定稿计划第 4.5 节 7 种组合语义）。 */
export function findNotes(
	snapshot: GraphLinkSnapshot,
	input: NoteFindQuery,
	tagTree?: OutlineListTree,
	mocTree?: OutlineListTree,
): NoteFindResult {
	const terms = splitQueryTerms(input.query);
	const rawTags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
	const tagMode = input.tagMode === 'any' ? 'any' : 'all';
	const includeChildren = input.includeChildren === true;
	const includeContent = input.includeContent !== false;
	const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 20), 50));
	const hiddenSet = buildHiddenPropertySet(input.hideProperties ?? DEFAULT_HIDDEN_PROPERTIES);
	const mocIndex = buildMocIndex(snapshot, mocTree);

	if (terms.length === 0 && rawTags.length === 0 && !input.relatedTo?.trim() && !input.inMoc?.trim()) {
		return { mode: 'usage', hits: [] };
	}

	const { expandedGroups, requestedKeys } = buildTagMatcher(rawTags, includeChildren, tagTree);
	const tagFilter = (p: SnapshotPage): boolean => pageMatchesTags(p, expandedGroups, tagMode);

	// 分支 1：指定了 `inMoc`。
	if (input.inMoc?.trim()) {
		return runMocSearch(snapshot, mocIndex, {
			inMoc: input.inMoc.trim(),
			relatedTo: input.relatedTo?.trim(),
			terms,
			rawTags,
			maxMocDepth: input.maxMocDepth ?? 3,
			includeContent,
			limit,
			hiddenSet,
			tagFilter,
		});
	}

	// 分支 2：仅 `relatedTo`（实体页 6 类信号 或 概念桥梁反链直查）。
	if (input.relatedTo?.trim()) {
		const target = input.relatedTo.trim();
		const relPage = resolvePageSelector(snapshot, target);
		if (!relPage) {
			const cKey = target.replace(/^\[\[|\]\]$/g, '').replace(/___/g, '/').toLowerCase();
			const refs = snapshot.ghostConceptInLinks.get(cKey);
			if (refs && refs.size > 0) {
				const hits: NoteFindHit[] = [];
				for (const pk of refs) {
					const page = snapshot.pagesByKey.get(pk);
					if (page && page.isValidNote && tagFilter(page)) {
						hits.push({
							path: page.path,
							pathKey: pk,
							pageName: page.pageName,
							score: 60,
							tags: page.signals.tags,
							reasons: [`引用概念桥 [[${snapshot.ghostConcepts.get(cKey) ?? cKey}]]`],
						});
					}
				}
				return {
					mode: 'concept-backlinks',
					targetLabel: snapshot.ghostConcepts.get(cKey) ?? target,
					totalHitCount: hits.length,
					hits: hits.slice(0, limit),
				};
			}
			return {
				mode: 'error',
				errorMessage: `参考笔记或概念桥梁 "${target}" 在当前图谱中不存在。`,
				hits: [],
			};
		}

		const bridgeInfo = getPageActiveConceptBridge(snapshot, mocIndex, relPage.pathKey);
		const relScores = computeRelatedScores(snapshot, mocIndex, relPage, Boolean(bridgeInfo));
		const hits: NoteFindHit[] = [];
		for (const [pk, rel] of relScores.entries()) {
			const page = snapshot.pagesByKey.get(pk);
			if (!page || !page.isValidNote || !tagFilter(page)) {
				continue;
			}
			const qScore = terms.length > 0 ? scorePageQuery(page, terms, includeContent, hiddenSet) : undefined;
			if (qScore && qScore.missingTerms.length > 0) {
				continue;
			}
			const hitBridge = getPageActiveConceptBridge(snapshot, mocIndex, pk);
			hits.push({
				path: page.path,
				pathKey: pk,
				pageName: page.pageName,
				score: rel.score + (qScore?.score ?? 0),
				tags: page.signals.tags,
				reasons: rel.reasons,
				conceptBridgeStatus: hitBridge?.status,
				conceptBridgeBodyChars: hitBridge?.bodyCharCount,
				conceptRefCount: hitBridge?.refCount,
			});
		}
		hits.sort((a, b) => b.score - a.score || a.pageName.localeCompare(b.pageName, 'zh-CN'));
		return {
			mode: 'related',
			targetLabel: relPage.pageName,
			memberships: mocIndex.mocsOfPage.get(relPage.pathKey) ?? [],
			totalHitCount: hits.length,
			hits: hits.slice(0, limit),
			isIsolatedNote: relScores.size === 0,
			conceptBridge: bridgeInfo
				? {
						status: bridgeInfo.status,
						refCount: bridgeInfo.refCount,
						bodyCharCount: bridgeInfo.bodyCharCount,
					}
				: undefined,
		};
	}

	// 分支 3：`tags` 与/或 `query`。
	const hits: NoteFindHit[] = [];
	const partialHits: NoteFindHit[] = [];
	for (const page of snapshot.pagesByKey.values()) {
		if (!page.isValidNote || !tagFilter(page)) {
			continue;
		}
		const isSameName = requestedKeys.size > 0 && requestedKeys.has(page.pageName.toLowerCase());
		if (terms.length === 0) {
			hits.push({
				path: page.path,
				pathKey: page.pathKey,
				pageName: page.pageName,
				score: isSameName ? 1000 : 50,
				tags: page.signals.tags,
				reasons: isSameName ? ['同名主题页'] : ['标签匹配'],
				isSameNameTopicPage: isSameName,
				topicPreview: isSameName ? extractTagPagePreview(page) : undefined,
			});
			continue;
		}
		const scored = scorePageQuery(page, terms, includeContent, hiddenSet);
		const hitBridge = getPageActiveConceptBridge(snapshot, mocIndex, page.pathKey);
		if (scored.missingTerms.length === 0) {
			hits.push({
				path: page.path,
				pathKey: page.pathKey,
				pageName: page.pageName,
				score: scored.score + (isSameName ? 200 : 0),
				tags: page.signals.tags,
				reasons: scored.reason ? [scored.reason] : [],
				isSameNameTopicPage: isSameName,
				topicPreview: isSameName ? extractTagPagePreview(page) : undefined,
				conceptBridgeStatus: hitBridge?.status,
				conceptBridgeBodyChars: hitBridge?.bodyCharCount,
				conceptRefCount: hitBridge?.refCount,
			});
		} else if (scored.matchedTerms.length > 0) {
			partialHits.push({
				path: page.path,
				pathKey: page.pathKey,
				pageName: page.pageName,
				score: scored.score,
				tags: page.signals.tags,
				reasons: [`部分命中（${scored.matchedTerms.length}/${terms.length}）`],
				missingTerms: scored.missingTerms,
			});
		}
	}

	hits.sort((a, b) => b.score - a.score || a.pageName.localeCompare(b.pageName, 'zh-CN'));
	partialHits.sort((a, b) => b.score - a.score || a.pageName.localeCompare(b.pageName, 'zh-CN'));

	const conceptHints: ConceptBridgeHint[] = [];
	if (terms.length > 0) {
		for (const [bridgeKey, info] of snapshot.conceptBridges.entries()) {
			if (!isActiveConceptBridge(info, mocIndex)) {
				continue;
			}
			if (terms.some((t) => info.display.toLowerCase().includes(t))) {
				const refKeys = snapshot.conceptBridgeInLinks.get(bridgeKey) ?? new Set();
				const samplePages = [...refKeys]
					.map((k) => snapshot.pagesByKey.get(k)?.pageName)
					.filter((n): n is string => Boolean(n))
					.slice(0, 5);
				conceptHints.push({
					name: info.display,
					refCount: info.refCount,
					samplePages,
					status: info.status,
					bodyCharCount: info.bodyCharCount,
				});
			}
		}
		conceptHints.sort((a, b) => b.refCount - a.refCount || a.name.localeCompare(b.name, 'zh-CN'));
	}

	let suggested: string[] | undefined;
	if (hits.length === 0 && rawTags.length > 0) {
		const pool = [
			...new Set([
				...[...snapshot.pagesByKey.values()].flatMap((p) => p.signals.tags),
				...(tagTree ? [...tagTree.allNodes.values()] : []),
			]),
		];
		suggested = [...new Set(rawTags.flatMap((tag) => suggestTags(tag, pool, 3)))].slice(0, 6);
	}

	return {
		mode: 'search',
		totalHitCount: hits.length,
		hits: hits.slice(0, limit),
		fallbackPartialHits: hits.length === 0 && partialHits.length > 0 ? partialHits.slice(0, 5) : undefined,
		conceptHints: conceptHints.length > 0 ? conceptHints.slice(0, 5) : undefined,
		suggestedTags: suggested && suggested.length > 0 ? suggested : undefined,
		queryTerms: terms,
		usedTags: rawTags,
	};
}
