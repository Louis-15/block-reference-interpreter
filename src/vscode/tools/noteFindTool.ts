/**
 * 工具：`#noteFind`（内部名 `tineBlockRef_noteFind`）。
 *
 * 严格遵循多图谱隔离规则（计划第 3 节第 5 条）：
 * - 传 `relatedTo` 或 `inMoc` 时严格限定在目标笔记所属图谱内解析；
 * - 同时传 `relatedTo` 与 `inMoc` 必须归属同一图谱（显式跨图谱直接拒绝）；
 * - `graphRoot` 未传且 `relatedTo` 已确定唯一图谱时，`inMoc` 直接在该图谱内解析；
 * - 同名实体页/目录页跨多图谱冲突时显式报错并列出 `graphRoot` 候选；
 * - 无 `relatedTo` / `inMoc` 的多图谱联合查询按总分降序合并重排后再按 `limit` 截取；
 * - 所有 `overrides` 按所属图谱 `isIndexedFile` 过滤，并硬编码排除 `outline-assistant/`。
 */

import * as vscode from 'vscode';

import { t } from '../../core/i18n';
import {
	buildGraphLinkSnapshot,
	isAssistantConfigPath,
	resolvePageSelector,
	type GraphLinkSnapshot,
} from '../../core/noteLinks';
import { findNotes, type NoteFindHit, type NoteFindResult } from '../../core/noteSearch';
import { renderNoteFind } from '../../core/noteSearchRender';
import type { OutlineListTree } from '../../core/outlineListTree';
import { loadGraphAssistantTrees } from '../assistantFiles';
import { readConfig } from '../config';
import { collectOpenMarkdownOverrides } from '../documentText';
import type { GraphHandle, GraphRegistry } from '../graphRegistry';
import { resolveScopedGraphs, textResult } from './common';

export interface NoteFindInput {
	query?: string;
	tags?: string[] | string;
	tagMode?: 'all' | 'any';
	includeChildren?: boolean;
	relatedTo?: string;
	inMoc?: string;
	maxMocDepth?: number;
	includeContent?: boolean;
	limit?: number;
	graphRoot?: string;
}

interface LoadedGraphContext {
	handle: GraphHandle;
	snapshot: GraphLinkSnapshot;
	tagTree?: OutlineListTree;
	mocTree?: OutlineListTree;
}

/** 归一化 `tags` 入参（对模型误传单字符串做容错）。 */
function normalizeTagsInput(raw: string[] | string | undefined): string[] {
	if (typeof raw === 'string') {
		return raw.trim() ? [raw.trim()] : [];
	}
	if (!Array.isArray(raw)) {
		return [];
	}
	return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

export class NoteFindTool implements vscode.LanguageModelTool<NoteFindInput> {
	constructor(private readonly registry: GraphRegistry) {}

	async invoke(
		options: vscode.LanguageModelToolInvocationOptions<NoteFindInput>,
		token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelToolResult> {
		await this.registry.ensureReady();
		if (token.isCancellationRequested) {
			return textResult(t('(call cancelled)'));
		}

		const scoped = resolveScopedGraphs(this.registry, options.input.graphRoot);
		if ('error' in scoped) {
			return textResult(scoped.error);
		}
		if (scoped.handles.length === 0) {
			return textResult(t('No Tine graph is currently indexed.'));
		}

		const config = readConfig();
		const limit = Math.max(1, Math.min(Math.trunc(options.input.limit ?? 20), 50));
		const maxMocDepth = Math.max(1, Math.min(Math.trunc(options.input.maxMocDepth ?? 3), 5));
		const tags = normalizeTagsInput(options.input.tags);
		const query = typeof options.input.query === 'string' ? options.input.query.trim() : undefined;
		const relatedTo = typeof options.input.relatedTo === 'string' ? options.input.relatedTo.trim() : undefined;
		const inMoc = typeof options.input.inMoc === 'string' ? options.input.inMoc.trim() : undefined;
		const overrides = collectOpenMarkdownOverrides();

		const contexts: LoadedGraphContext[] = [];
		for (const handle of scoped.handles) {
			const { tagTree, mocTree } = await loadGraphAssistantTrees(handle.root);
			const snapshot = buildGraphLinkSnapshot(
				handle.root,
				handle.index,
				overrides,
				(fp) => handle.service.isIndexedFile(fp) && !isAssistantConfigPath(fp, handle.root),
			);
			contexts.push({ handle, snapshot, tagTree, mocTree });
		}

		const baseQuery = {
			query,
			tags,
			tagMode: options.input.tagMode === 'any' ? ('any' as const) : ('all' as const),
			includeChildren: options.input.includeChildren === true,
			maxMocDepth,
			includeContent: options.input.includeContent !== false,
			limit,
			hideProperties: config.hideProperties,
		};

		// 有 `relatedTo` 或 `inMoc` 时先执行严格的单图谱归属与冲突判定。
		if (relatedTo || inMoc) {
			const routed = this.routeScopedTarget(contexts, relatedTo, inMoc);
			if ('error' in routed) {
				return textResult(routed.error);
			}
			if (routed.kind === 'concept-multi') {
				const parts: string[] = [];
				for (const ctx of routed.contexts) {
					const res = findNotes(ctx.snapshot, { ...baseQuery, relatedTo }, ctx.tagTree, ctx.mocTree);
					parts.push(
						`## [${ctx.handle.name}]\n${renderNoteFind(res, {
							maxChars: Math.max(1000, Math.floor(config.maxOutputChars / routed.contexts.length)),
							formatPath: (p) => this.registry.formatDisplayPath(p, ctx.handle.root),
						})}`,
					);
				}
				return textResult(parts.join('\n\n'));
			}
			const ctx = routed.context;
			const result = findNotes(ctx.snapshot, { ...baseQuery, relatedTo, inMoc }, ctx.tagTree, ctx.mocTree);
			return textResult(
				renderNoteFind(result, {
					maxChars: config.maxOutputChars,
					formatPath: (p) => this.registry.formatDisplayPath(p, ctx.handle.root),
				}),
			);
		}

		// 全空检查：直接返回用法提示。
		if (!query && tags.length === 0) {
			return textResult(renderNoteFind({ mode: 'usage', hits: [] }));
		}

		// 无 `relatedTo` / `inMoc`：多图谱联合搜索，按总分降序合并重排后再按 limit 截取。
		if (contexts.length === 1) {
			const ctx = contexts[0]!;
			const result = findNotes(ctx.snapshot, baseQuery, ctx.tagTree, ctx.mocTree);
			return textResult(
				renderNoteFind(result, {
					maxChars: config.maxOutputChars,
					formatPath: (p) => this.registry.formatDisplayPath(p, ctx.handle.root),
				}),
			);
		}

		const mergedHits: Array<{ hit: NoteFindHit; root: string }> = [];
		const mergedPartial: Array<{ hit: NoteFindHit; root: string }> = [];
		const conceptHints: NonNullable<NoteFindResult['conceptHints']> = [];
		const suggestedTags = new Set<string>();
		let totalHitCount = 0;

		for (const ctx of contexts) {
			const res = findNotes(ctx.snapshot, { ...baseQuery, limit: 50 }, ctx.tagTree, ctx.mocTree);
			totalHitCount += res.totalHitCount ?? res.hits.length;
			for (const hit of res.hits) {
				mergedHits.push({ hit, root: ctx.handle.root });
			}
			for (const pHit of res.fallbackPartialHits ?? []) {
				mergedPartial.push({ hit: pHit, root: ctx.handle.root });
			}
			conceptHints.push(...(res.conceptHints ?? []));
			for (const st of res.suggestedTags ?? []) {
				suggestedTags.add(st);
			}
		}

		mergedHits.sort((a, b) => b.hit.score - a.hit.score || a.hit.pageName.localeCompare(b.hit.pageName, 'zh-CN'));
		mergedPartial.sort((a, b) => b.hit.score - a.hit.score || a.hit.pageName.localeCompare(b.hit.pageName, 'zh-CN'));

		const pathOwner = new Map<string, string>();
		for (const item of [...mergedHits, ...mergedPartial]) {
			if (item.hit.path) {
				pathOwner.set(item.hit.path, item.root);
			}
		}

		const combined: NoteFindResult = {
			mode: 'search',
			totalHitCount,
			hits: mergedHits.slice(0, limit).map((x) => x.hit),
			fallbackPartialHits:
				mergedHits.length === 0 && mergedPartial.length > 0
					? mergedPartial.slice(0, 5).map((x) => x.hit)
					: undefined,
			conceptHints: conceptHints.length > 0 ? conceptHints.sort((a, b) => b.refCount - a.refCount).slice(0, 5) : undefined,
			suggestedTags: suggestedTags.size > 0 ? [...suggestedTags].slice(0, 6) : undefined,
		};

		return textResult(
			renderNoteFind(combined, {
				maxChars: config.maxOutputChars,
				formatPath: (p) => this.registry.formatDisplayPath(p, pathOwner.get(p)),
			}),
		);
	}

	/** 路由 `relatedTo` / `inMoc` 的归属图谱，防止跨图谱静默混查或同名误选。 */
	private routeScopedTarget(
		contexts: readonly LoadedGraphContext[],
		relatedTo?: string,
		inMoc?: string,
	):
		| { kind: 'single'; context: LoadedGraphContext }
		| { kind: 'concept-multi'; contexts: LoadedGraphContext[] }
		| { error: string } {
		if (relatedTo) {
			const relMatches = contexts.filter((ctx) => resolvePageSelector(ctx.snapshot, relatedTo) !== undefined);
			if (relMatches.length > 1) {
				return { error: this.formatAmbiguousError(relatedTo, relMatches) };
			}
			if (relMatches.length === 1) {
				const targetCtx = relMatches[0]!;
				if (inMoc) {
					const mocInSame = resolvePageSelector(targetCtx.snapshot, inMoc);
					if (!mocInSame) {
						const mocInOther = contexts.filter(
							(ctx) => ctx !== targetCtx && resolvePageSelector(ctx.snapshot, inMoc) !== undefined,
						);
						if (mocInOther.length > 0) {
							return {
								error: t(
									'Refused cross-graph query: relatedTo "{0}" belongs to graph "{1}", while inMoc "{2}" is in another graph ({3}).',
									relatedTo,
									targetCtx.handle.root,
									inMoc,
									mocInOther.map((c) => c.handle.root).join(', '),
								),
							};
						}
					}
				}
				return { kind: 'single', context: targetCtx };
			}

			// 无实体页命中：若未传 `inMoc`，检查是否命中了未建页概念桥梁。
			if (!inMoc) {
				const cKey = relatedTo.replace(/^\[\[|\]\]$/g, '').replace(/___/g, '/').toLowerCase();
				const conceptMatches = contexts.filter((ctx) => ctx.snapshot.ghostConceptInLinks.has(cKey));
				if (conceptMatches.length === 1) {
					return { kind: 'single', context: conceptMatches[0]! };
				}
				if (conceptMatches.length > 1) {
					return { kind: 'concept-multi', contexts: conceptMatches };
				}
			}
			return {
				error: t('Note or concept bridge "{0}" was not found in any scoped graph.', relatedTo),
			};
		}

		// 仅传 `inMoc`
		const mocMatches = contexts.filter((ctx) => resolvePageSelector(ctx.snapshot, inMoc!) !== undefined);
		if (mocMatches.length > 1) {
			return { error: this.formatAmbiguousError(inMoc!, mocMatches) };
		}
		if (mocMatches.length === 1) {
			return { kind: 'single', context: mocMatches[0]! };
		}
		return {
			error: t('MOC page "{0}" was not found in any scoped graph.', inMoc!),
		};
	}

	private formatAmbiguousError(selector: string, matches: readonly LoadedGraphContext[]): string {
		const list = matches.map((m) => `  - ${m.handle.root}`).join('\n');
		return t(
			'"{0}" matches notes in multiple graphs. Please pass `graphRoot` to disambiguate:\n{1}',
			selector,
			list,
		);
	}

	async prepareInvocation(
		options: vscode.LanguageModelToolInvocationPrepareOptions<NoteFindInput>,
	): Promise<vscode.PreparedToolInvocation> {
		if (options.input.relatedTo) {
			return { invocationMessage: t('Finding notes related to "{0}"', options.input.relatedTo) };
		}
		if (options.input.inMoc) {
			return { invocationMessage: t('Searching inside MOC "{0}"', options.input.inMoc) };
		}
		return { invocationMessage: t('Finding notes across the graph') };
	}
}
