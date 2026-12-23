/**
 * 工具：读取整篇笔记并把块引用就地展开。
 *
 * 为什么需要它：AI 用内置读文件工具只能看到 `((uuid))` 原文。
 * 这个工具一次性返回「带完整上下文」的版本，让 AI 不必先读文件、再逐个查 UUID，
 * 少一次工具调用就少一轮等待，也避免模型忘记查引用。
 *
 * 全程只在内存里拼字符串，不写任何文件。
 */

import * as vscode from 'vscode';

import { parseMarkdown } from '../../core/blockParser';
import { buildExpandedNoteWithBudget } from '../../core/expandNote';
import { GraphIndex } from '../../core/graphIndex';
import { resolveBlock } from '../../core/resolve';
import type { GraphRegistry } from '../graphRegistry';
import { readFileText, readConfig } from '../indexService';
import { getBlockTitle, measureSubtree } from '../../core/render';
import { formatCrossGraphUuidHint, textResult, truncate } from './common';
import { t } from '../../core/i18n';

export interface ReadNoteInput {
	/** 笔记文件路径；相对路径按已加载图谱解析。 */
	filePath: string;
	/** 可选：限定在指定图谱根目录（或唯一图谱名）内解析同名相对路径。 */
	graphRoot?: string;
	/**
	 * 输出模式：
	 * - `summary` 每个引用只给目标块首行 + 子块数，一次能看全所有引用
	 * - `expand`（默认）整篇展开块引用
	 * - `list` 只列引用清单
	 * - `both` 清单 + 展开
	 */
	mode?: 'summary' | 'expand' | 'list' | 'both';
	/** 是否包含子块，默认 true。 */
	includeChildren?: boolean;
	/** 嵌套引用展开深度；不传则用配置值。 */
	maxDepth?: number;
}

/**
 * 最终兜底截断时的额外余量。
 *
 * 内部预算已经把总量控制在 `maxOutputChars` 附近，但尾部那段
 * 「以下 N 处未展开」的提示必须保住——它一旦被切掉，
 * 模型就会误以为拿到的是完整内容，进而给出片面结论。
 */
const tailReserveMargin = 600;

/**
 * 引用清单里一项的可读描述。
 *
 * @param detailed 是否附带子块数与字符数（summary 模式用）。
 */
function describeReference(
	registry: GraphRegistry,
	index: GraphIndex,
	ownerRoot: string | undefined,
	uuid: string,
	detailed = false,
): string {
	const candidates = index.lookupBlocks(uuid);
	if (candidates.length === 0) {
		const crossHint = formatCrossGraphUuidHint(registry, uuid, ownerRoot);
		const missingText = t('⚠ The target block does not exist (it may have been deleted)');
		return crossHint ? `${missingText} — ${crossHint}` : missingText;
	}
	const first = candidates[0];
	if (!first) {
		return t('(block data missing)');
	}
	const block = first.parsed.blocks[first.blockIndex];
	const title = block ? getBlockTitle(block.ownLines[0] ?? '') : '';
	const suffix = candidates.length > 1 ? t(' ({0} more duplicate definitions)', candidates.length - 1) : '';

	if (!detailed || !block) {
		return `→ ${title}${suffix}`;
	}

	// summary 模式额外给出「有多大」：AI 据此判断值不值得深入读。
	const size = measureSubtree(first.parsed, first.blockIndex);
	const meta = t('({0} child blocks, {1} chars)', block.children.length, size.chars);
	return `→ ${title} ${meta}${suffix}`;
}

export class ReadNoteTool implements vscode.LanguageModelTool<ReadNoteInput> {
	constructor(private readonly registry: GraphRegistry) {}

	async invoke(
		options: vscode.LanguageModelToolInvocationOptions<ReadNoteInput>,
		token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelToolResult> {
		await this.registry.ensureReady();
		if (token.isCancellationRequested) {
			return textResult(t('(call cancelled)'));
		}

		const input = options.input;
		if (!input.filePath || input.filePath.trim().length === 0) {
			return textResult(
				t('The filePath parameter is missing. Pass the absolute path of the note, or a path relative to the graph root, for example `pages/some-note.md`.'),
			);
		}

		const routed = this.registry.resolveFile(input.filePath, input.graphRoot);
		if (routed.kind !== 'ok') {
			return textResult(routed.message);
		}
		const { absolutePath, displayPath, handle, graphRoot } = routed;
		const config = readConfig();
		// 展开与摘要严格只以所属图谱索引为准（跨库命中仅附加提示，绝不冒充本库可渲染引用）。
		const index = handle?.index ?? new GraphIndex();
		const mode = input.mode ?? 'expand';

		const content = await this.readContent(absolutePath);
		if (content === undefined) {
			return textResult(
				t('Cannot read file: {0}\n', absolutePath) +
					t('Check that the path is correct. The graph root is: {0}', graphRoot ?? t('(not detected)')),
			);
		}

		const parsed = parseMarkdown(absolutePath, content);
		const referenceCount = parsed.references.length;

		/**
		 * summary 模式：一次看全所有引用，但每个只给首行 + 规模。
		 *
		 * 为什么不并进 `list`：`list` 是「有哪些引用」，只给 UUID 和首行；
		 * `summary` 是「这些引用各自多大」，多了子块数与字符数，
		 * 让 AI 能判断「哪一个值得深入」。两者用途不同，输出也不同。
		 *
		 * 注意：它**不是**完全不受输出上限约束。极端情况下（引用数百处）
		 * 仍会被 `truncate` 截断，所以文案只说「通常不会」，并在截断时明确告知。
		 */
		if (mode === 'summary') {
			const parts: string[] = [
				t('# Note: {0}', displayPath),
				t('{0} source lines, {1} block references in total.', parsed.lines.length, referenceCount),
			];

			if (referenceCount === 0) {
				parts.push(t('This note contains no block references.'));
				return textResult(parts.join('\n\n'));
			}

			parts.push(
				t(
					'Every reference is listed below with its target block first line and size. To read any of them in full, call `blockRef` with the UUID — or read a section directly with `blockRef` (filePath + startLine + endLine).',
				),
			);

			const lines = parsed.references.map(
				(hit) =>
					t(
						'- line {0} `{1}` {2}',
						hit.line + 1,
						hit.uuid,
						describeReference(this.registry, index, graphRoot, hit.uuid, true),
					),
			);
			parts.push(t('## Block reference summary\n\n{0}', lines.join('\n')));

			/**
			 * 截断时必须明说。
			 *
			 * summary 的体积与引用数线性相关（实测约 100 字符/处），常规笔记远低于
			 * 上限；但 200+ 处引用的极端笔记仍可能超。此时静默截断最危险——
			 * 模型会以为拿到了全部引用，进而得出「这篇只引用了这些」的错误结论。
			 */
			const body = parts.join('\n\n');
			const cap = config.maxOutputChars + tailReserveMargin;
			if (body.length <= cap) {
				return textResult(body);
			}

			const kept = body.slice(0, cap);
			// 切在最后一个完整行，避免留下半截条目。
			const lastBreak = kept.lastIndexOf('\n');
			const clipped = lastBreak > 0 ? kept.slice(0, lastBreak) : kept;
			const shown = clipped.split('\n').filter((line) => line.startsWith('- line ')).length;

			return textResult(
				clipped +
					'\n\n' +
					t(
						'⚠ {0} of {1} references are shown; the rest was cut by the output limit. Call `blockNote` with `mode: "list"` for the complete list, or read sections with `blockRef` (filePath + startLine + endLine).',
						shown,
						referenceCount,
					),
			);
		}

		/**
		 * 引用多时自动附带清单。
		 *
		 * 理由：模型只看展开内容时，无法知道「还有哪些引用没展开」。
		 * 清单很短（每行几十字符），不会挤占多少预算，
		 * 却能让模型在需要时精准地再调 `blockRef`。
		 */
		const autoListThreshold = 8;
		const shouldList =
			mode === 'list' || mode === 'both' || (mode === 'expand' && referenceCount > autoListThreshold);

		const parts: string[] = [
			t('# Note: {0}', displayPath),
			t('{0} source lines, {1} block references in total.', parsed.lines.length, referenceCount),
		];

		if (shouldList) {
			const listLines = parsed.references.map(
				(hit) =>
					t(
						'- line {0} `{1}` {2}',
						hit.line + 1,
						hit.uuid,
						describeReference(this.registry, index, graphRoot, hit.uuid),
					),
			);
			parts.push(
				listLines.length > 0
					? t('## Block reference list\n\n{0}', listLines.join('\n'))
					: t('## Block reference list\n\n(this file has no block references)'),
			);
		}

		let expandedInfo = '';
		if (mode === 'expand' || mode === 'both') {
			/**
			 * 预算要扣掉三部分：
			 * - 清单与头部已占用的字符
			 * - 尾部「未展开」提示的预留（否则最终兜底截断会把提示切掉，
			 *   模型就不知道内容是不完整的）
			 */
			const usedByHead = parts.join('\n\n').length + 200;
			const tailReserve = 600;
			const remainingBudget = Math.max(config.maxOutputChars - usedByHead - tailReserve, 2000);

			const result = buildExpandedNoteWithBudget(
				{ lines: parsed.lines, references: parsed.references },
				{
					includeHeader: false,
					fileName: displayPath,
					maxChars: remainingBudget,
					resolve: (uuid) => {
						const resolved = resolveBlock(index, uuid, {
							includeChildren: input.includeChildren ?? true,
							maxDepth: input.maxDepth ?? config.maxDepth,
							// 单个块也给个上限，避免一篇笔记里有一个超大块就把预算吃光。
							maxChars: Math.min(remainingBudget, 8000),
							hideProperties: config.hideProperties,
						});
						const crossHint = resolved.notFound
							? formatCrossGraphUuidHint(this.registry, uuid, graphRoot)
							: undefined;
						return crossHint ? `${resolved.text}\n${crossHint}` : resolved.text;
					},
				},
			);

			parts.push(t('## Expanded content\n\n{0}', result.text));

			if (result.skipped.length > 0) {
				expandedInfo =
					t('Expanded {0} references; {1} more were not expanded because of the output budget. ', result.expandedCount, result.skipped.length) +
					t('The full list is in the block reference list above; read them by UUID with blockRef when needed.');
			} else {
				expandedInfo = t('All {0} references were expanded.', result.expandedCount);
			}
		}

		if (expandedInfo) {
			parts.splice(2, 0, expandedInfo);
		}

		// 最终兜底：即使内部预算已控制，仍防一手极端情况（如单个块异常巨大）。
		return textResult(truncate(parts.join('\n\n'), config.maxOutputChars + tailReserveMargin));
	}

	/** 读文件内容：编辑器有未保存修改时用编辑器内容。 */
	private async readContent(absolutePath: string): Promise<string | undefined> {
		for (const document of vscode.workspace.textDocuments) {
			if (document.uri.fsPath === absolutePath) {
				return document.getText();
			}
		}

		try {
			return await readFileText(absolutePath);
		} catch {
			return undefined;
		}
	}

	async prepareInvocation(
		options: vscode.LanguageModelToolInvocationPrepareOptions<ReadNoteInput>,
	): Promise<vscode.PreparedToolInvocation> {
		return {
			invocationMessage: t('Reading the note and expanding block references: {0}', options.input.filePath),
		};
	}
}
