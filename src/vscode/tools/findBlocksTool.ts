/**
 * 工具：按标题/内容查找块。
 *
 * 用途：AI 想引用一个已有块时，先找到它的 UUID；没有 ID 的块则拿到
 * 文件 + 行号，再调用 `#blockMakeRef` 补 ID。
 *
 * 搜索会合并「索引中的其他文件」与「已打开文档的实时文本」，
 * 避免 AI 刚写的内容在搜索里看不见。
 */

import * as vscode from 'vscode';

import { searchBlocks } from '../../core/blockSearch';
import { parseMarkdown } from '../../core/blockParser';
import { t } from '../../core/i18n';
import { buildNoteOutline, outlineWasCollapsed, renderOutline } from '../../core/noteOutline';
import type { GraphRegistry } from '../graphRegistry';
import { readConfig } from '../indexService';
import { collectOpenMarkdownOverrides, readCurrentText } from '../documentText';
import { resolveScopedGraphs, textResult } from './common';

export interface FindBlocksInput {
	/** 查询词；空格分隔多个词，全部命中才算匹配。配合 filePath 时可留空，表示列举该文件的块。 */
	query?: string;
	/** 只搜索指定文件；相对路径按已加载图谱解析。 */
	filePath?: string;
	/** 可选：限定在指定图谱根目录（或唯一图谱名）内搜索或消歧同名相对路径。 */
	graphRoot?: string;
	/** 最多返回多少条，默认 10，最大 200。 */
	limit?: number;
	/** 是否搜索块正文（`ownLines`），默认只搜索块首行。 */
	includeContent?: boolean;
	/** 只返回 Markdown 标题块（`# ` / `## ` …）；用于「某篇笔记的第 N 个标题」这类定位。 */
	headingsOnly?: boolean;
	/** 配合 `headingsOnly`：只保留某一层级（1 = `#`，2 = `##` …）。 */
	headingLevel?: number;
	/**
	 * 输出成「笔记目录」：每节带行范围与本节引用数，可直接拿去按行精读。
	 *
	 * 与 `headingsOnly` 的区别：那个只列标题，这个额外给「这一节到哪结束、
	 * 里面有几处块引用」，AI 因此能判断该不该深入，并直接拿到行范围。
	 */
	outline?: boolean;
	/**
	 * 配合 `outline: true`：**列到**第 N 级（1 = 只列 `#`，2 = 列 `#` 与 `##` …）。
	 *
	 * 刻意与 `headingLevel` 分开，因为两者语义相反：
	 * - `headingLevel` 是**精确匹配**（配合 `headingsOnly`，只要那一层）；
	 * - `outlineDepth` 是**上限匹配**（列到那一层为止）。
	 * 共用一个参数会让「先看标题清单、再换 outline 想看深一层」拿到不同集合，
	 * 而且没有任何提示。
	 */
	outlineDepth?: number;
}

export class FindBlocksTool implements vscode.LanguageModelTool<FindBlocksInput> {
	constructor(private readonly registry: GraphRegistry) {}

	async invoke(
		options: vscode.LanguageModelToolInvocationOptions<FindBlocksInput>,
		token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelToolResult> {
		await this.registry.ensureReady();
		if (token.isCancellationRequested) {
			return textResult(t('(call cancelled)'));
		}

		const query = typeof options.input.query === 'string' ? options.input.query.trim() : '';
		const headingsOnly = options.input.headingsOnly === true;
		const requestedGraphRoot =
			typeof options.input.graphRoot === 'string' ? options.input.graphRoot.trim() : undefined;

		/**
		 * 目录模式：必须指定 filePath。
		 *
		 * 放在关键词匹配之前——目录是「整篇的结构」，与查询词无关。
		 */
		if (options.input.outline === true) {
			if (!options.input.filePath) {
				return textResult(
					t('outline mode needs a filePath: pass the note you want the outline of, for example `pages/some-note.md`.'),
				);
			}
			const routed = this.registry.resolveFile(options.input.filePath, requestedGraphRoot);
			if (routed.kind !== 'ok') {
				return textResult(routed.message);
			}
			return this.buildOutlineResult(
				routed.absolutePath,
				routed.displayPath,
				options.input,
			);
		}

		if (query.length === 0 && !options.input.filePath) {
			return textResult(
				t(
					'The query parameter is missing. Pass a block title or a phrase from the block, or pass filePath (optionally with headingsOnly: true) to list blocks in one note.',
				),
			);
		}

		const limit = Math.max(1, Math.min(options.input.limit ?? 10, 200));
		const headingLevel =
			typeof options.input.headingLevel === 'number' && options.input.headingLevel >= 1
				? Math.min(Math.trunc(options.input.headingLevel), 6)
				: undefined;
		const overrides = collectOpenMarkdownOverrides();
		const pathDepth = readConfig().backlinkPathDepth;

		let targetPath: string | undefined;
		let targetDisplayPath = '';
		let targetHandles = this.registry.getAll();

		if (options.input.filePath) {
			const routed = this.registry.resolveFile(options.input.filePath, requestedGraphRoot);
			if (routed.kind !== 'ok') {
				return textResult(routed.message);
			}
			targetPath = routed.absolutePath;
			targetDisplayPath = routed.displayPath;
			targetHandles = routed.handle ? [routed.handle] : [];
		} else {
			const scoped = resolveScopedGraphs(this.registry, requestedGraphRoot);
			if ('error' in scoped) {
				return textResult(scoped.error);
			}
			targetHandles = scoped.handles;
		}

		const merged: Array<{
			candidate: ReturnType<typeof searchBlocks>[number];
			graphRoot: string;
		}> = [];

		for (const handle of targetHandles) {
			const hits = searchBlocks(handle.index, {
				query,
				filePath: targetPath,
				limit,
				includeContent: options.input.includeContent ?? false,
				headingsOnly,
				headingLevel,
				pathDepth,
				overrides,
			});
			for (const hit of hits) {
				merged.push({ candidate: hit, graphRoot: handle.root });
			}
		}

		// 若指定了单文件但该文件未归属任何已索引图谱（例如工作区未检测到图谱），兜底为空提示。
		const finalHits = merged.slice(0, limit);

		if (finalHits.length === 0) {
			if (query.length === 0) {
				return textResult(t('No heading block found in {0}.', targetDisplayPath));
			}
			return textResult(
				t('No block matched "{0}". Try a shorter query, or set includeContent: true to search block bodies.', query),
			);
		}

		const lines: string[] = [
			query.length === 0
				? t('Listed {0} block(s) in {1}.', finalHits.length, targetDisplayPath)
				: t('Found {0} candidate block(s) for "{1}".', finalHits.length, query),
			'',
		];

		// 列举模式（空 query）用单行紧凑格式：大纲动辄上百条，
		// 每条都带「面包屑 + 子树规模 + 空行」会显著拖慢模型读完的速度。
		const compact = query.length === 0;

		for (let index = 0; index < finalHits.length; index++) {
			const entry = finalHits[index];
			if (!entry) {
				continue;
			}
			const { candidate, graphRoot } = entry;
			const displayPath = this.registry.formatDisplayPath(candidate.path, graphRoot);

			if (compact) {
				const idText = candidate.uuid
					? t('ID: {0}', candidate.uuid)
					: candidate.invalidId
						? t('invalid id: {0}', candidate.invalidId)
						: t('no id');
				lines.push(
					`${index + 1}. ${displayPath}:${candidate.startLine + 1}  ${candidate.title || t('(empty block)')}  ${idText}`,
				);
				continue;
			}

			lines.push(
				t(
					'{0}. {1}:{2}  block "{3}"',
					index + 1,
					displayPath,
					candidate.startLine + 1,
					candidate.title || t('(empty block)'),
				),
			);

			if (candidate.pathText) {
				lines.push(`   ${t('Path: {0}', candidate.pathText)}`);
			}
			lines.push(`   ${t('Subtree: {0} descendant block(s)', candidate.subtreeSize)}`);

			if (candidate.uuid) {
				lines.push(`   ${t('ID: {0}', candidate.uuid)}`);
			} else if (candidate.invalidId) {
				lines.push(
					`   ${t('Invalid ID: {0} (not a standard UUID; fix it before relying on it)', candidate.invalidId)}`,
				);
			} else {
				lines.push(
					`   ${t('No id:: yet. Call #blockMakeRef with this file and line to add one.')}`,
				);
			}

			if (candidate.matchedIn === 'content' && candidate.contentLine !== undefined) {
				lines.push(`   ${t('Matched in body at line {0}.', candidate.contentLine + 1)}`);
			}
			lines.push('');
		}

		return textResult(lines.join('\n').trimEnd());
	}

	async prepareInvocation(
		options: vscode.LanguageModelToolInvocationPrepareOptions<FindBlocksInput>,
	): Promise<vscode.PreparedToolInvocation> {
		return {
			invocationMessage:
				options.input.outline === true
					? t('Listing the outline of {0}', options.input.filePath ?? '')
					: (options.input.query ?? '').trim().length === 0
						? t('Listing blocks in {0}', options.input.filePath ?? '')
						: t('Searching blocks for "{0}"', options.input.query ?? ''),
		};
	}

	/**
	 * 生成「笔记目录」：每节带行范围与本节的块引用数。
	 *
	 * 为什么这条路径重要：整篇展开平均膨胀 2.5 倍，2 万字符预算下常常只能
	 * 展开不到一半的引用。目录只有几百字符，却足以让 AI 定位到该读哪一节，
	 * 再配合按行读只取那一段——这才是真正减少往返的方式。
	 */
	private async buildOutlineResult(
		absolutePath: string,
		displayPath: string,
		input: FindBlocksInput,
	): Promise<vscode.LanguageModelToolResult> {
		// 编辑器优先：用户可能刚改过还没保存，目录应当反映眼前的这一版。
		const content = await readCurrentText(absolutePath);
		if (content === undefined) {
			return textResult(t('Cannot read file: {0}', displayPath));
		}

		const parsed = parseMarkdown(absolutePath, content);
		const outlineOptions = {
			limit: input.limit ?? 200,
			// 目录模式用 outlineDepth（上限匹配），不要用 headingLevel（精确匹配）。
			maxLevel:
				typeof input.outlineDepth === 'number' && input.outlineDepth >= 1
					? Math.min(Math.trunc(input.outlineDepth), 6)
					: undefined,
		};
		const entries = buildNoteOutline(parsed, outlineOptions);
		const collapsed = outlineWasCollapsed(parsed, outlineOptions);

		const totalReferences = parsed.references.length;
		const lines: string[] = [
			t('Outline of {0}: {1} entries, {2} block references in total.', displayPath, entries.length, totalReferences),
			'',
		];

		if (entries.length === 0) {
			lines.push(t('This note has no headings and no blocks to list.'));
			return textResult(lines.join('\n'));
		}

		// 格式说明必须写清楚：模型据此决定「要不要读、读哪一段」。
		lines.push(
			t(
				'Format: `startLine–endLine  # level title  N references`. Pass the range to `#blockRef` (filePath + startLine + endLine) to read just that section.',
			),
		);
		if (collapsed) {
			// 不说明的话，模型会以为这篇笔记只有一二级标题。
			lines.push(
				t(
					'This note has many headings, so only the top levels are listed. To see deeper levels, call again with `outlineDepth: 3` (or 4).',
				),
			);
		}
		lines.push('');
		lines.push(renderOutline(entries));

		return textResult(lines.join('\n'));
	}
}
