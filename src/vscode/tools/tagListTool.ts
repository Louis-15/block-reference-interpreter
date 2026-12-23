/**
 * 工具：`#tagList`（内部名 `tineBlockRef_tagList`）。
 *
 * 一次调用返回每个图谱的两部分纯 Logseq 大纲：
 * 1. 受控标签大纲（含有效覆盖数与同名主题页状态）；
 * 2. 总入口与 `moc-tree.md` 已登记目录页大纲（供 `#noteFind` 的 `inMoc` 直接使用）。
 * 可选 `includeIssues: true` 同时体检两份配置文件。
 */

import * as vscode from 'vscode';

import { t } from '../../core/i18n';
import { buildGraphLinkSnapshot, isAssistantConfigPath } from '../../core/noteLinks';
import { listTags } from '../../core/noteSearch';
import { renderTagList } from '../../core/noteSearchRender';
import { loadGraphAssistantTrees } from '../assistantFiles';
import { readConfig } from '../config';
import { collectOpenMarkdownOverrides } from '../documentText';
import type { GraphRegistry } from '../graphRegistry';
import { resolveScopedGraphs, textResult } from './common';

export interface TagListInput {
	/** 可选：多图谱下限定单个图谱根目录或唯一图谱名。 */
	graphRoot?: string;
	/** 可选：是否同时体检 `tag-tree.md` 与 `moc-tree.md`，默认 false。 */
	includeIssues?: boolean;
	/** 可选：最多展示多少个标签，默认 200，夹取到 [1, 200]。 */
	limit?: number;
}

export class TagListTool implements vscode.LanguageModelTool<TagListInput> {
	constructor(private readonly registry: GraphRegistry) {}

	async invoke(
		options: vscode.LanguageModelToolInvocationOptions<TagListInput>,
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
		const limit = Math.max(1, Math.min(Math.trunc(options.input.limit ?? 200), 200));
		const includeIssues = options.input.includeIssues === true;
		const overrides = collectOpenMarkdownOverrides();
		const multi = scoped.handles.length > 1;
		const sections: string[] = [];

		for (const handle of scoped.handles) {
			if (token.isCancellationRequested) {
				return textResult(t('(call cancelled)'));
			}
			const { tagTree, mocTree } = await loadGraphAssistantTrees(handle.root);
			// 严格按所属图谱过滤 overrides，并硬编码排除 outline-assistant/ 配置文件。
			const snapshot = buildGraphLinkSnapshot(
				handle.root,
				handle.index,
				overrides,
				(fp) => handle.service.isIndexedFile(fp) && !isAssistantConfigPath(fp, handle.root),
			);
			const data = listTags(handle.name, snapshot, tagTree, mocTree, includeIssues);
			sections.push(
				renderTagList(data, {
					limit,
					includeIssues,
					showHeader: multi,
					maxChars: Math.max(1000, Math.floor(config.maxOutputChars / scoped.handles.length)),
				}),
			);
		}

		return textResult(sections.join('\n\n'));
	}

	async prepareInvocation(
		options: vscode.LanguageModelToolInvocationPrepareOptions<TagListInput>,
	): Promise<vscode.PreparedToolInvocation> {
		return {
			invocationMessage: options.input.includeIssues
				? t('Listing tags, MOCs, and checking configuration trees')
				: t('Listing tags and registered MOCs'),
		};
	}
}
