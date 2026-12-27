/**
 * 跨笔记检索结果纯文本渲染与字符预算收口（零 `vscode` 依赖）。
 *
 * 沿用 `backlinkReportRender.ts` 模式：
 * - 所有对外可见文案走 `t('英文原文', ...)` + `l10n/bundle.l10n.zh-cn.json`；
 * - `#tagList` 输出两部分纯 Logseq `- ` 大纲（标签大纲 + 总入口与已登记目录页大纲），无制表线；
 * - `#noteFind` 优先在完整条目边界内按 `maxOutputChars` 收口并提示缩圈方式。
 */

import { t } from './i18n';
import type { MocSkeletonSection } from './mocIndex';
import type { NoteFindHit, NoteFindResult, TagListResult } from './noteSearchTypes';
import { renderOutlineListTree } from './outlineListTree';
import { toTagKey } from './pageTags';

/** 渲染选项。 */
export interface RenderBudgetOptions {
	/** 最大输出字符预算，默认 20000。 */
	maxChars?: number;
	/** 展示文件路径转换器（多图谱时传 `registry.formatDisplayPath`）。 */
	formatPath?: (filePath: string) => string;
}

/** 按完整条目边界收口并附加截断提示。 */
function finalizeWithinBudget(lines: string[], maxChars: number, hintText?: string): string {
	const full = lines.join('\n').trimEnd();
	if (full.length <= maxChars) {
		return full;
	}
	const footer = `\n\n${hintText ?? t('(output exceeded the {0} character limit and was truncated)', maxChars)}`;
	const bodyBudget = Math.max(0, maxChars - footer.length);
	const kept: string[] = [];
	let length = 0;
	for (const line of lines) {
		const nextLen = length + (kept.length > 0 ? 1 : 0) + line.length;
		if (nextLen > bodyBudget) {
			break;
		}
		kept.push(line);
		length = nextLen;
	}
	return `${kept.join('\n').trimEnd()}${footer}`;
}

/** 渲染单图谱 `#tagList` 结果。 */
export function renderTagList(
	result: TagListResult,
	options: { limit?: number; includeIssues?: boolean; showHeader?: boolean; maxChars?: number } = {},
): string {
	const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 200), 200));
	const maxChars = options.maxChars ?? 20000;
	const lines: string[] = [];

	if (options.showHeader) {
		lines.push(`## [${result.graphName}]`);
	}
	lines.push(
		t(
			'Valid notes: {0}, tagged: {1}.',
			result.validNoteCount,
			result.taggedNoteCount,
		),
	);
	lines.push('');

	// 第一部分：标签大纲（纯 Logseq `- ` 缩进）。
	lines.push(t('### Tag Outline'));
	if (result.tagCounts.size === 0) {
		lines.push(`- ${t('(no tags found)')}`);
	} else {
		const renderedKeys = new Set<string>();
		let count = 0;
		const formatTag = (display: string, key: string): string => {
			renderedKeys.add(key);
			const bucket = result.tagCounts.get(key);
			const n = bucket?.count ?? 0;
			const status =
				bucket?.pageStatus === 'missing'
					? ` [${t('no topic page')}]`
					: bucket?.pageStatus === 'placeholder'
						? ` [${t('placeholder page')}]`
						: '';
			return `${display} (${n})${status}`;
		};

		if (result.hasTagTree && result.tagTree) {
			for (const line of renderOutlineListTree(result.tagTree, formatTag)) {
				if (count >= limit) {
					break;
				}
				lines.push(line);
				count += 1;
			}
		}

		// 未在树中出现的标签按篇数降序附在末尾。
		const extras = [...result.tagCounts.entries()]
			.filter(([key]) => !renderedKeys.has(key))
			.sort((a, b) => b[1].count - a[1].count || a[1].display.localeCompare(b[1].display, 'zh-CN'));
		for (const [key, bucket] of extras) {
			if (count >= limit) {
				lines.push(t('... ({0} more tag(s) omitted; increase limit to view all)', extras.length));
				break;
			}
			lines.push(`- ${formatTag(bucket.display, key)}`);
			count += 1;
		}
	}

	// 第二部分：总入口与已登记目录页大纲。
	lines.push('');
	lines.push(t('### Registered MOC Outline (for `inMoc`)'));
	if (!result.hasMocTree || !result.mocTree) {
		lines.push(`- ${t('(no outline-assistant/moc-tree.md configured; pass any note name to `inMoc` for a single-level view)')}`);
	} else {
		const mocByNameKey = new Map<string, { display: string; validCount: number; isIndex: boolean }>();
		for (const info of result.mocCounts.values()) {
			mocByNameKey.set(toTagKey(info.display), info);
		}
		// 若 moc-tree.md 的顶级节点已包含 index:: 页，则不再单独重复打印一行总入口。
		const idxKey = result.mocTree.indexPage ? toTagKey(result.mocTree.indexPage) : undefined;
		if (result.mocTree.indexPage && idxKey && !result.mocTree.roots.includes(idxKey)) {
			const idxInfo = mocByNameKey.get(idxKey);
			lines.push(`- ${result.mocTree.indexPage} (${idxInfo?.validCount ?? 0}) [${t('index')}]`);
		}
		const mocLines = renderOutlineListTree(result.mocTree, (display, key) => {
			const info = mocByNameKey.get(key);
			const suffix = info?.isIndex ? ` [${t('index')}]` : '';
			return `${display} (${info?.validCount ?? 0})${suffix}`;
		});
		lines.push(...mocLines);
	}

	// 可选第三部分：体检问题。
	if (options.includeIssues && (result.tagAudit || result.mocAudit)) {
		lines.push('');
		lines.push(t('### Health Check'));
		appendAuditLines(lines, result);
	}

	return finalizeWithinBudget(
		lines,
		maxChars,
		t('(output exceeded the {0} character limit; try lowering `limit` or specifying `graphRoot`)', maxChars),
	);
}

function appendAuditLines(lines: string[], result: TagListResult): void {
	const ta = result.tagAudit;
	const ma = result.mocAudit;
	let hasIssue = false;

	if (ta) {
		// 对关键检查项显式输出 0 项状态，避免 AI 误以为工具未执行而额外扫盘。
		if (ta.unregisteredTags.length > 0) {
			hasIssue = true;
			lines.push(`- ${t('Unregistered tags ({0}): {1}', ta.unregisteredTags.length, ta.unregisteredTags.map((x) => `${x.tag}(${x.count})`).join(', '))}`);
		} else {
			lines.push(`- ${t('Unregistered tags: 0')}`);
		}
		if (ta.danglingTreeTags.length > 0) {
			hasIssue = true;
			lines.push(`- ${t('Dangling tags in tag-tree.md ({0}): {1}', ta.danglingTreeTags.length, ta.danglingTreeTags.join(', '))}`);
		}
		if (ta.missingParentIssues.length > 0) {
			hasIssue = true;
			const sample = ta.missingParentIssues.slice(0, 15).map((i) => `${i.filePath}: ${i.childTag} ← ${i.missingParents.join('/')}`);
			lines.push(`- ${t('Notes missing parent tags ({0}): {1}', ta.missingParentIssues.length, sample.join('; '))}`);
		}
		if (ta.suspectedBadSeparators.length > 0) {
			hasIssue = true;
			lines.push(`- ${t('Suspected bad separators ({0}): {1} (use full-width comma "，" to separate multiple tags; if it is one valid tag, register it in tag-tree.md to exempt it)', ta.suspectedBadSeparators.length, ta.suspectedBadSeparators.map((x) => x.tag).join(', '))}`);
		}
		if (ta.caseMismatches.length > 0) {
			hasIssue = true;
			lines.push(`- ${t('Case mismatches ({0}): {1}', ta.caseMismatches.length, ta.caseMismatches.map((x) => `${x.variant} ≠ ${x.canonical}`).join(', '))}`);
		}
		if (ta.treeCycles.length > 0) {
			hasIssue = true;
			lines.push(`- ${t('Tag tree cycles: {0}', ta.treeCycles.map((c) => c.path.join(' → ')).join('; '))}`);
		}
	}

	if (ma) {
		if (ma.missingIndexPage) {
			hasIssue = true;
			lines.push(`- ${t('Missing index:: page in moc-tree.md: {0}', ma.missingIndexPage)}`);
		}
		if (ma.missingMocPages.length > 0) {
			hasIssue = true;
			lines.push(`- ${t('Missing pages in moc-tree.md ({0}): {1}', ma.missingMocPages.length, ma.missingMocPages.join(', '))}`);
		} else {
			lines.push(`- ${t('Missing pages in moc-tree.md: 0')}`);
		}
		if (ma.treeCycles.length > 0) {
			hasIssue = true;
			lines.push(`- ${t('MOC tree cycles: {0}', ma.treeCycles.map((c) => c.path.join(' → ')).join('; '))}`);
		}
	}

	if (!hasIssue) {
		lines.push(`- ${t('No issues found.')}`);
	}
}

/** 渲染目录骨架区块。 */
function renderSkeletonLines(sections: readonly MocSkeletonSection[]): string[] {
	if (sections.length === 0) {
		return [`- ${t('(empty MOC)')}`];
	}
	const lines: string[] = [];
	for (const section of sections) {
		const conceptText = section.conceptCount > 0 ? `, ${t('{0} concept link(s)', section.conceptCount)}` : '';
		lines.push(`- ${section.title} (${t('{0} note(s)', section.validNoteCount)}${conceptText})`);
		for (const sub of section.subMocs) {
			lines.push(`  - [${t('MOC')}] ${sub.name} (${t('{0} note(s)', sub.validNoteCount)})`);
		}
	}
	return lines;
}

/** 渲染单条命中。 */
function formatHitLine(hit: NoteFindHit, index: number, formatPath: (p: string) => string): string[] {
	const badges: string[] = [];
	if (hit.isSameNameTopicPage) {
		badges.push(`[${t('same-name topic page')}]`);
	}
	if (hit.isRegisteredMoc) {
		badges.push(`[${t('MOC · {0} entries, pass inMoc: "{1}" for skeleton', hit.mocEntryCount ?? 0, hit.pageName)}]`);
	} else if (hit.unregisteredHighOutlinkCount !== undefined) {
		badges.push(`[${t('unregistered, {0} outlinks', hit.unregisteredHighOutlinkCount)}]`);
	}
	if (hit.conceptBridgeStatus && !hit.isConceptEntry) {
		badges.push(`[${t('concept bridge · {0} ref(s)', hit.conceptRefCount ?? 0)}]`);
	}
	if (hit.viaTreeMount) {
		badges.push(`[${t('tree mount')}]`);
	}
	if ((hit.alsoAtCount ?? 0) > 0) {
		badges.push(`[${t('also at {0} other place(s)', hit.alsoAtCount ?? 0)}]`);
	}

	const loc = hit.isConceptEntry ? hit.pageName : `${hit.pageName} (${formatPath(hit.path)})`;
	const tagSuffix = hit.tags.length > 0 ? `  tags: ${hit.tags.join('，')}` : '';
	const badgeSuffix = badges.length > 0 ? ` ${badges.join(' ')}` : '';
	const out = [`${index + 1}. ${loc}${badgeSuffix}${tagSuffix}`];

	if (hit.reasons.length > 0) {
		out.push(`   ${hit.reasons.join(' · ')}`);
	}
	if (hit.topicPreview) {
		out.push(`   ${t('Topic first-block preview: {0}', hit.topicPreview)}`);
	}
	if (hit.missingTerms && hit.missingTerms.length > 0) {
		out.push(`   ${t('Missing terms: {0}', hit.missingTerms.join(', '))}`);
	}
	return out;
}

/** 渲染 `#noteFind` 结果（支持预算截断）。 */
export function renderNoteFind(result: NoteFindResult, options: RenderBudgetOptions = {}): string {
	const maxChars = options.maxChars ?? 20000;
	const formatPath = options.formatPath ?? ((p: string) => p.replace(/\\/g, '/'));
	const lines: string[] = [];

	if (result.mode === 'usage') {
		return [
			t('Please pass at least one filter to #noteFind:'),
			`1. ${t('`inMoc` (optionally with `query` / `tags`) — browse or search within a registered MOC.')}`,
			`2. ${t('`relatedTo` (note name/path or concept bridge) — find linked notes, cross-note block refs, siblings, shared tags & concept bridges.')}`,
			`3. ${t('`tags` (strictly front-matter `tags::`, with `tagMode: "all" | "any"` and `includeChildren`).')}`,
			`4. ${t('`query` (space-separated short terms, co-occurrence ranked).')}`,
		].join('\n');
	}

	if (result.mode === 'error') {
		return result.errorMessage ?? t('No matching result.');
	}

	if (result.mode === 'skeleton') {
		lines.push(t('MOC skeleton for "{0}":', result.mocName ?? ''));
		lines.push('');
		lines.push(...renderSkeletonLines(result.skeleton ?? []));
		lines.push('');
		lines.push(
			t(
				'Note: passing only `inMoc` returns skeleton counts (`maxMocDepth` only controls directory recursion, not a full note list). To list notes inside, add `query`/`tags`, use `relatedTo`, or read the MOC page directly.',
			),
		);
		return finalizeWithinBudget(lines, maxChars);
	}

	if (result.mode === 'concept-backlinks') {
		const total = result.totalHitCount ?? result.hits.length;
		lines.push(
			total > result.hits.length
				? t('Concept bridge "[[{0}]]" (no page file yet) is referenced by {1} note(s), showing first {2}:', result.targetLabel ?? '', total, result.hits.length)
				: t('Concept bridge "[[{0}]]" (no page file yet) is referenced by {1} note(s):', result.targetLabel ?? '', result.hits.length),
		);
		lines.push('');
		result.hits.forEach((hit, idx) => lines.push(...formatHitLine(hit, idx, formatPath)));
		return finalizeWithinBudget(lines, maxChars);
	}

	if (result.mode === 'related') {
		const total = result.totalHitCount ?? result.directRelatedCount ?? result.hits.length;
		if (result.mocName) {
			lines.push(
				total > result.hits.length
					? t('Direct relations to "{0}" inside MOC "{1}": {2}, showing first {3}.', result.targetLabel ?? '', result.mocName, total, result.hits.length)
					: t('Direct relations to "{0}" inside MOC "{1}": {2}.', result.targetLabel ?? '', result.mocName, result.directRelatedCount ?? result.hits.length),
			);
		} else {
			lines.push(
				total > result.hits.length
					? t('Notes related to "{0}": {1}, showing first {2} (increase `limit` or add filters to narrow down).', result.targetLabel ?? '', total, result.hits.length)
					: t('Notes related to "{0}": {1}.', result.targetLabel ?? '', result.hits.length),
			);
		}
		if (result.conceptBridge) {
			const statusLabel =
				result.conceptBridge.status === 'placeholder'
					? t('placeholder page')
					: t('short note · {0} chars', result.conceptBridge.bodyCharCount);
			lines.push(
				t(
					'Concept bridge ({0}, referenced by {1} note(s)); direct references are ranked first.',
					statusLabel,
					result.conceptBridge.refCount,
				),
			);
		}
		if (result.memberships && result.memberships.length > 0) {
			const nav = result.memberships.map((m) => {
				const tag = m.viaTreeMount ? ` [${t('tree mount')}]` : '';
				return `${m.mocName}${m.sectionPath ? ` › ${m.sectionPath}` : ''}${tag}`;
			});
			lines.push(t('Belongs to MOC: {0}', nav.join(' | ')));
		}
		if (result.isIsolatedNote) {
			lines.push(t('This note appears isolated (no links, block refs, MOC siblings, shared tags, or concept bridges). Try `query` instead.'));
		}
		lines.push('');
		result.hits.forEach((hit, idx) => lines.push(...formatHitLine(hit, idx, formatPath)));
		if (result.fallbackSkeleton && result.fallbackSkeleton.length > 0) {
			lines.push('');
			lines.push(t('Fewer than 3 direct relations found. Skeleton of "{0}" is attached below:', result.mocName ?? ''));
			lines.push(...renderSkeletonLines(result.fallbackSkeleton));
		}
		return finalizeWithinBudget(lines, maxChars);
	}

	// `search` 模式
	const scope = result.mocName ? t(' inside MOC "{0}"', result.mocName) : '';
	const total = result.totalHitCount ?? result.hits.length;
	lines.push(
		total > result.hits.length
			? t('Found {0} note(s){1}, showing first {2} (increase `limit` or add filters to narrow down).', total, scope, result.hits.length)
			: t('Found {0} note(s){1}.', result.hits.length, scope),
	);
	if (result.originBodyMatched) {
		lines.push(t('Note: the starting MOC page "{0}" itself also matches the query in its body.', result.mocName ?? ''));
	}
	if (result.budgetHit) {
		lines.push(t('Note: MOC traversal hit the 500-node budget; add more keywords or lower `maxMocDepth`.'));
	}
	if (result.conceptHints && result.conceptHints.length > 0) {
		lines.push('');
		lines.push(t('Matching concept bridges:'));
		for (const hint of result.conceptHints) {
			const statusLabel =
				hint.status === 'placeholder'
					? t('placeholder page')
					: hint.status === 'short'
						? t('short note · {0} chars', hint.bodyCharCount ?? 0)
						: t('no page file yet');
			lines.push(`- [[${hint.name}]] (${statusLabel}, ${t('{0} ref(s)', hint.refCount)}): ${hint.samplePages.join(', ')}`);
		}
	}
	lines.push('');

	if (result.hits.length === 0) {
		lines.push(t('No exact matches found.'));
		if (result.suggestedTags && result.suggestedTags.length > 0) {
			lines.push(t('Did you mean tag(s): {0}?', result.suggestedTags.join(', ')));
		}
		if (result.fallbackPartialHits && result.fallbackPartialHits.length > 0) {
			lines.push('');
			lines.push(t('Partial matches (consider splitting Chinese terms with spaces):'));
			result.fallbackPartialHits.forEach((hit, idx) => lines.push(...formatHitLine(hit, idx, formatPath)));
		}
	} else {
		result.hits.forEach((hit, idx) => lines.push(...formatHitLine(hit, idx, formatPath)));
		if ((result.ancestorOnlyExtraCount ?? 0) > 0) {
			lines.push('');
			lines.push(t('({0} more note(s) matched only via ancestor MOC name; add keywords to narrow down.)', result.ancestorOnlyExtraCount ?? 0));
		}
	}

	return finalizeWithinBudget(
		lines,
		maxChars,
		t('(output exceeded the {0} character limit; try lowering `limit` or adding filters)', maxChars),
	);
}
