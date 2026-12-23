/**
 * 悬停内容的统一构建。
 *
 * 为什么抽出来：行内渲染与 HoverProvider 都要显示「块 + 子块」，
 * 两处各写一份必然走偏。抽成一个函数，改一处两边同步。
 *
 * 布局策略（围绕一个硬限制设计）：
 * VS Code 的 hover 只能返回**一个** MarkdownString，全部内容渲染在同一个
 * 有最大高度的滚动容器里，没有任何 API 能生成独立的悬浮容器。
 * 既然无法「固定」按钮，那就让内容**根本不需要滚动**：
 * 预览行数默认压到 6 行，整体高度远低于容器上限，
 * 于是底部的按钮永远可见，鼠标不必滚动即可点击。
 * 行数可由 `tineBlockRef.hoverPreviewLines` 调整；
 * 调得过大时仍可能出现滚动，那是配置取舍而非布局缺陷。
 */

import * as vscode from 'vscode';

import type { GraphIndex } from '../core/graphIndex';
import { getBlockTitle, renderBlockTreeWithSize, stripHeadingMarks } from '../core/render';
import { encodeCommandArgs } from './tools/common';
import { t } from '../core/i18n';

/** 构建悬停内容所需的配置。 */
export interface HoverContentConfig {
	/** 预览显示多少行。 */
	hoverPreviewLines: number;
	/** 渲染时隐藏的属性名。 */
	hideProperties: string[];
	/** 是否去掉标题的 `#` 标记。 */
	stripHeadingMarks: boolean;
}

/**
 * 生成底部的操作行。
 *
 * 只放「展开全文」一个链接。
 *
 * 为什么不再放「反向链接」：被引块的来源文件与行号已经显示在悬停最上方，
 * 用户点过去就能看到，再挂一个反链入口属于重复信息。
 * 反向链接功能本身保留为独立命令（命令面板可调）。
 *
 * 为什么不做 Ctrl+Click（DocumentLink）：
 * VS Code 会为 DocumentLink 自动追加 `(ctrl + 单击)` 提示，
 * 而按钮已经就在悬停框最下方、鼠标稍微下移即可点击，
 * 再多一条需要记快捷键的路径反而多余。
 */
function buildExpandLink(uuid: string, graphRoot?: string): string {
	const args = graphRoot ? [uuid, graphRoot] : [uuid];
	return `[${t('Expand full text')}](command:blockReferenceInterpreter.expandBlockById?${encodeCommandArgs(args)})`;
}

/**
 * 生成某个 UUID 的悬停 Markdown。
 *
 * 覆盖三种情况：
 * - 块存在：写来源、规模、首行标题，再给一段内容预览
 * - 块不存在：明确说「未找到」，并给反链查询入口
 * - 重复定义：列出全部候选，让用户自己判断
 */
export function buildBlockHover(
	index: GraphIndex,
	uuid: string,
	config: HoverContentConfig,
	options: { graphRoot?: string; formatPath?: (absolutePath: string) => string } = {},
): vscode.MarkdownString {
	const markdown = new vscode.MarkdownString();
	markdown.isTrusted = true;
	markdown.supportHtml = false;

	const candidates = index.lookupBlocks(uuid);

	if (candidates.length === 0) {
		markdown.appendMarkdown(`${t('**⚠ Block not found**')}\n\n`);
		markdown.appendMarkdown(
			t('UUID `{0}` has no matching block. It may have been deleted, or the reference comes from another graph.', uuid),
		);
		return markdown;
	}

	if (candidates.length > 1) {
		markdown.appendMarkdown(
			`${t('**⚠ This UUID is defined in {0} places** (it may have been copied and pasted). All candidates are listed below:', candidates.length)}\n\n`,
		);
	}

	for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
		const candidate = candidates[candidateIndex];
		if (!candidate) {
			continue;
		}
		const block = candidate.parsed.blocks[candidate.blockIndex];
		if (!block) {
			continue;
		}

		if (candidates.length > 1) {
			markdown.appendMarkdown(`---\n\n${t('**Candidate {0} / {1}**', candidateIndex + 1, candidates.length)}\n\n`);
		}

		const sourcePath = options.formatPath
			? options.formatPath(candidate.location.path)
			: vscode.workspace.asRelativePath(candidate.location.path, false).replace(/\\/g, '/');
		const rawTitle = getBlockTitle(block.ownLines[0] ?? '');
		const title = config.stripHeadingMarks ? stripHeadingMarks(rawTitle) : rawTitle;

		/**
		 * 尺寸与预览正文一次遍历拿到。
		 *
		 * 预览选项（`hoverPreviewLines` 截断、隐藏属性）与这里的尺寸无关：
		 * 尺寸统计的是原始块树，所以合并后两者仍然是同一组数字。
		 */
		const { text: renderedText, size } = renderBlockTreeWithSize(candidate.parsed, candidate.blockIndex, {
			includeChildren: true,
			hideProperties: config.hideProperties,
			stripHeadingMarks: config.stripHeadingMarks,
		});

		markdown.appendMarkdown(
			`${t('`{0}` line {1} · {2} lines / {3} characters', sourcePath, block.startLine + 1, size.lines, size.chars)}\n\n`,
		);
		markdown.appendMarkdown(`**${title}**\n\n`);

		if (config.hoverPreviewLines > 0) {
			const preview = buildPreviewFromRendered(renderedText, config, title);
			if (preview) {
				// 用代码块包裹：既能保留缩进结构，也避免笔记里的 ==高亮== 等语法在 hover 里被渲染。
				markdown.appendCodeblock(preview, 'markdown');
			}
		}

		// 按钮放最后；前面刻意不写「已截断」提示——来源行已有总行数，
		// 「展开全文」本身也说明了还有更多内容，再占一行不划算。
		markdown.appendMarkdown(`\n${buildExpandLink(uuid, options.graphRoot)}`);
	}

	return markdown;
}

/**
 * 生成预览文本：从已渲染的子树文本里按行截断。
 *
 * 预览刻意包含子块：只显示块首行往往是一句概括，「背后的内容」恰恰在子块里。
 *
 * 与「自己再渲染一遍」相比：调用方通常为了显示尺寸已经渲染过一次，
 * 重复渲染同一棵子树是纯浪费。
 *
 * @param displayedTitle 上方已经单独用粗体显示过的标题。
 *   渲染结果的第一行与它重复，这里直接跳过——悬停框的每一行高度都很宝贵。
 */
function buildPreviewFromRendered(
	rendered: string,
	config: HoverContentConfig,
	displayedTitle: string,
): string {
	const lines = rendered.split('\n');
	if ((lines[0] ?? '').trim() === displayedTitle.trim()) {
		lines.shift();
	}

	// 去掉开头因跳过标题而产生的空行。
	while (lines.length > 0 && (lines[0] ?? '').trim() === '') {
		lines.shift();
	}

	if (lines.length === 0) {
		return '';
	}
	if (lines.length <= config.hoverPreviewLines) {
		return lines.join('\n');
	}
	return [...lines.slice(0, config.hoverPreviewLines), '…'].join('\n');
}
export function getInlineTitle(
	index: GraphIndex,
	uuid: string,
	maxTitleLength: number,
	showMissing: boolean,
	stripMarks: boolean,
): string | undefined {
	const candidates = index.lookupBlocks(uuid);

	if (candidates.length === 0) {
		return showMissing ? t('⚠ Block not found') : undefined;
	}

	const first = candidates[0];
	if (!first) {
		return undefined;
	}
	const block = first.parsed.blocks[first.blockIndex];
	if (!block) {
		return undefined;
	}

	let title = getBlockTitle(block.ownLines[0] ?? '');
	if (stripMarks) {
		title = stripHeadingMarks(title);
	}
	if (title.length === 0) {
		title = t('(empty block)');
	}
	if (candidates.length > 1) {
		title = t('{0} ({1} duplicates)', title, candidates.length);
	}

	return truncateTitle(title, maxTitleLength);
}

/** 标题过长会把这行撑爆，截断并加省略号。 */
export function truncateTitle(text: string, maxLength: number): string {
	const normalized = text.replace(/\s+/g, ' ').trim();
	if (normalized.length <= maxLength) {
		return normalized;
	}
	return `${normalized.slice(0, maxLength)}…`;
}
