/**
 * 工具：按 UUID 或行范围读取笔记块内容。
 *
 * 两条并列路径：
 * - **按 UUID**：AI 在笔记里看到 `((uuid))` 时用，拿到该块及其全部子树；
 * - **按行范围**：配合 `#blockFind` 的 `outline` 模式用，目录给出「行 91–119」，
 *   直接只读那一段，范围内引用照常展开。
 *
 * 第二条路径是「先看目录再精读」能落地的关键：没有它，AI 看到行范围也无法只读那几行。
 *
 * 全程在内存里完成，不产生任何文件。
 */

import * as vscode from 'vscode';

import { parseMarkdown } from '../../core/blockParser';
import { buildExpandedNoteWithBudget } from '../../core/expandNote';
import type { GraphIndex } from '../../core/graphIndex';
import { sliceLines } from '../../core/lineSlice';
import { resolveBlock, resolveBlocks } from '../../core/resolve';
import { readConfig } from '../indexService';
import { readCurrentText } from '../documentText';
import { normalizeFilePath, normalizeUuid, textResult, toDisplayPath, truncate } from './common';
import { t } from '../../core/i18n';

export interface ReadBlockInput {
	/** 要读取的块 UUID，可一次传多个。与 filePath + 行范围二选一。 */
	blockIds?: string[];
	/**
	 * 按行范围读取某篇笔记的片段（与 blockIds 二选一）。
	 *
	 * 配合 `#blockFind` 的 `outline` 模式使用：目录给出「行 91–119」，
	 * 直接把这个范围传进来就能只读那一节，范围内的块引用照常展开。
	 */
	filePath?: string;
	/** 起始行（1-based，含）。仅在给了 filePath 时生效。 */
	startLine?: number;
	/** 结束行（1-based，含）。省略时读到文件末尾。 */
	endLine?: number;
	/** 是否包含子块，默认 true。 */
	includeChildren?: boolean;
	/** 紧凑模式：每个块只输出首行正文。 */
	compact?: boolean;
	/** 嵌套引用展开深度；不传则用配置值。 */
	maxDepth?: number;
}

export class ReadBlockTool implements vscode.LanguageModelTool<ReadBlockInput> {
	constructor(
		private readonly getIndex: () => GraphIndex,
		private readonly ensureReady: () => Promise<void>,
		private readonly getGraphRoot: () => string | undefined,
	) {}

	async invoke(
		options: vscode.LanguageModelToolInvocationOptions<ReadBlockInput>,
		token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelToolResult> {
		await this.ensureReady();
		if (token.isCancellationRequested) {
			return textResult(t('(call cancelled)'));
		}

		const input = options.input;

		// 按行范围读取：与按 UUID 读取是两条并列的路径，先分流再各自处理。
		if (input.filePath && input.startLine !== undefined) {
			return this.readByLineRange(input, token);
		}

		const rawIds = Array.isArray(input.blockIds) ? input.blockIds : [];
		const uuids = [...new Set(rawIds.map(normalizeUuid).filter((id) => id.length > 0))];

		if (uuids.length === 0) {
			return textResult(
				t(
					'No valid block UUID received. Pass an ID such as `66c73a56-ddda-44d2-80dd-009e44406fd4`, or pass filePath + startLine to read a line range.',
				),
			);
		}
		if (uuids.length > 20) {
			return textResult(
				t('At most 20 UUIDs per call; received {0}. Please split into several calls.', uuids.length),
			);
		}

		const config = readConfig();
		const index = this.getIndex();

		const results = resolveBlocks(index, uuids, {
			includeChildren: input.includeChildren ?? true,
			compact: input.compact ?? false,
			maxDepth: input.maxDepth ?? config.maxDepth,
			maxChars: config.maxOutputChars,
			hideProperties: config.hideProperties,
		});

		const sections = results.map((result) => result.text);
		const missing = results.filter((result) => result.notFound).map((result) => result.uuid);
		const ambiguous = results.filter((result) => result.duplicateCount > 0).map((result) => result.uuid);

		const summary: string[] = [t('Read {0} blocks.', uuids.length)];
		if (missing.length > 0) {
			summary.push(
				t('{0} of them were not found: {1}. These references may be stale.', missing.length, missing.join(', ')),
			);
		}
		if (ambiguous.length > 0) {
			summary.push(
				t(
					'{0} of them have duplicate definitions: {1}. All candidates are listed.',
					ambiguous.length,
					ambiguous.join(', '),
				),
			);
		}
		if (results.some((result) => result.truncated)) {
			summary.push(
				t('Part of the output was truncated to fit the character budget. For the full content, use a smaller batch or compact mode.'),
			);
		}

		return textResult([...summary, '', ...sections].join('\n\n'));
	}

	async prepareInvocation(
		options: vscode.LanguageModelToolInvocationPrepareOptions<ReadBlockInput>,
	): Promise<vscode.PreparedToolInvocation> {
		if (options.input.filePath && options.input.startLine !== undefined) {
			const range =
				options.input.endLine !== undefined
					? `${options.input.startLine}–${options.input.endLine}`
					: t('from line {0}', options.input.startLine);
			return {
				invocationMessage: t('Reading {0} lines {1}', options.input.filePath, range),
			};
		}
		const count = Array.isArray(options.input.blockIds) ? options.input.blockIds.length : 0;
		return {
			invocationMessage: t('Reading {0} block references', count),
		};
	}

	/**
	 * 按行范围读取笔记片段。
	 *
	 * 存在的理由：目录给出的是行范围而不是 UUID。没有这条路径，
	 * AI 即使看到了「12.2.1 在行 91–119」也无法只读那一段，
	 * 「先看目录再精读」就落不了地。
	 *
	 * 范围内出现的块引用会被就地展开——与整篇展开用的是同一套逻辑，
	 * 只是把输入从「整个文件」换成了「这几行」。
	 */
	private async readByLineRange(
		input: ReadBlockInput,
		token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelToolResult> {
		const graphRoot = this.getGraphRoot();
		const absolutePath = normalizeFilePath(input.filePath ?? '', graphRoot);
		const displayPath = toDisplayPath(absolutePath, graphRoot);

		const content = await readCurrentText(absolutePath);
		if (content === undefined) {
			return textResult(t('Cannot read file: {0}', displayPath));
		}

		const parsed = parseMarkdown(absolutePath, content);
		const config = readConfig();

		// 工具参数是 1-based（与报错、编辑器行号一致），内部统一用 0-based。
		const startLine = Math.max(0, (input.startLine ?? 1) - 1);
		const requestedEnd =
			input.endLine !== undefined ? Math.max(0, input.endLine - 1) : undefined;

		/**
		 * 越界必须在切之前拦下来。
		 *
		 * 否则「只给 startLine」时 `endLine` 会被填成文件末行，`sliceLines`
		 * 再把两个值排序夹取，于是一个明显错误的行号会被静默夹到最后一行——
		 * 模型会以为「第 99999 行只有 1 行内容」，而不会意识到参数错了。
		 * 给了 endLine 时却会正常报错，同一类错误两种行为，很误导。
		 */
		if (startLine >= parsed.lines.length) {
			return textResult(
				t(
					'The requested start line ({0}) is outside this note; it has {1} lines.',
					startLine + 1,
					parsed.lines.length,
				),
			);
		}

		const endLine = requestedEnd ?? Math.max(0, parsed.lines.length - 1);

		const slice = sliceLines(parsed, startLine, endLine);
		if (slice.lines.length === 0) {
			return textResult(
				t(
					'The requested range ({0}–{1}) is outside this note; it has {2} lines.',
					startLine + 1,
					endLine + 1,
					parsed.lines.length,
				),
			);
		}

		if (token.isCancellationRequested) {
			return textResult(t('(call cancelled)'));
		}

		const index = this.getIndex();
		const expandResult = buildExpandedNoteWithBudget(
			{ lines: slice.lines, references: slice.references },
			{
				includeHeader: false,
				maxChars: config.maxOutputChars,
				resolve: (uuid) =>
					resolveBlock(index, uuid, {
						includeChildren: input.includeChildren ?? true,
						maxDepth: input.maxDepth ?? config.maxDepth,
						maxChars: Math.min(config.maxOutputChars, 8000),
						hideProperties: config.hideProperties,
					}).text,
			},
		);

		/**
		 * 行号必须重新对齐到**原文件**。
		 *
		 * `buildExpandedNoteWithBudget` 收到的是切片，它内部的 `hit.line`
		 * 是相对切片的 0-based 行号。这里把展开内容整体挪回原文件坐标，
		 * 否则 AI 会以为「第 3 行」在文件开头。
		 */
		const header = t(
			'{0} lines {1}–{2} ({3} lines){4}\n{5} block references in this range; expanded {6}.',
			displayPath,
			slice.startLine + 1,
			slice.endLine + 1,
			slice.lines.length,
			slice.expanded ? t(', widened to whole blocks') : '',
			slice.references.length,
			expandResult.expandedCount,
		);

		const parts = [header, '', expandResult.text];

		if (expandResult.skipped.length > 0) {
			parts.push(
				'',
				t(
					'Some references were not expanded because of the output budget. Call blockRef with their UUIDs, or narrow the range.',
				),
			);
		}

		return textResult(truncate(parts.join('\n'), config.maxOutputChars + 600));
	}
}
