/**
 * 工具：查询块的反向链接。
 *
 * 等价于 Tine 的 `tine refs --block <uuid>`，但走内存索引，
 * 在 Windows 上可用（Tine 自己的 CLI 读命令在该平台不可用）。
 */

import * as vscode from 'vscode';

import { buildBacklinkReport, renderBacklinkReport } from '../../core/backlinkReport';
import type { GraphRegistry } from '../graphRegistry';
import { readConfig } from '../indexService';
import { normalizeUuid, resolveScopedGraphs, textResult } from './common';
import { t } from '../../core/i18n';

export interface FindBacklinksInput {
	/** 目标块的 UUID。 */
	blockId: string;
	/** 最多返回多少条，默认 50。 */
	limit?: number;
	/** 可选：限定在指定图谱根目录（或唯一图谱名）内查询反链。 */
	graphRoot?: string;
}

export class FindBacklinksTool implements vscode.LanguageModelTool<FindBacklinksInput> {
	constructor(private readonly registry: GraphRegistry) {}

	async invoke(
		options: vscode.LanguageModelToolInvocationOptions<FindBacklinksInput>,
		token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelToolResult> {
		await this.registry.ensureReady();
		if (token.isCancellationRequested) {
			return textResult(t('(call cancelled)'));
		}

		const uuid = normalizeUuid(options.input.blockId ?? '');
		if (!uuid) {
			return textResult(
				t('The blockId parameter is missing. Pass the block UUID, for example `66c73a56-ddda-44d2-80dd-009e44406fd4`.'),
			);
		}

		const scoped = resolveScopedGraphs(this.registry, options.input.graphRoot);
		if ('error' in scoped) {
			return textResult(scoped.error);
		}
		const handles = scoped.handles;
		if (handles.length === 0) {
			return textResult(t('No Tine graph is currently indexed.'));
		}

		const limit = Math.max(1, Math.min(options.input.limit ?? 50, 200));
		const maxPathDepth = readConfig().backlinkPathDepth;
		const multiGraph = this.registry.isMultiGraph();

		// 单图谱时保持与原版完全一致的输出格式。
		if (handles.length === 1) {
			const only = handles[0]!;
			const report = buildBacklinkReport(only.index, uuid, { maxPathDepth });
			const text = renderBacklinkReport(report, {
				graphRoot: only.root,
				maxItemsPerGroup: limit,
				maxTotalItems: limit,
				purpose: 'tool',
			});
			return textResult(multiGraph ? `## [${only.name}]\n\n${text}` : text);
		}

		// 多图谱联合查询：优先展示包含定义或引用的图谱，避免输出一堆空报告。
		const sections: string[] = [];
		let remaining = limit;
		for (const handle of handles) {
			const report = buildBacklinkReport(handle.index, uuid, { maxPathDepth });
			if (report.definitions.length === 0 && report.itemCount === 0) {
				continue;
			}
			const budget = Math.max(1, remaining);
			const text = renderBacklinkReport(report, {
				graphRoot: handle.root,
				maxItemsPerGroup: budget,
				maxTotalItems: budget,
				purpose: 'tool',
			});
			sections.push(`## [${handle.name}]\n\n${text}`);
			remaining = Math.max(0, remaining - report.itemCount);
			if (remaining === 0) {
				break;
			}
		}

		if (sections.length === 0) {
			const names = handles.map((h) => h.name).join(', ');
			return textResult(
				t('No block or backlink found for `{0}` across loaded graphs ({1}).', uuid, names),
			);
		}

		return textResult(sections.join('\n\n---\n\n'));
	}

	async prepareInvocation(): Promise<vscode.PreparedToolInvocation> {
		return { invocationMessage: t('Looking up backlinks for the block') };
	}
}
