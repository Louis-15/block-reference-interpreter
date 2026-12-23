/**
 * 扩展配置读取。
 *
 * 独立成文件的原因：`readConfig` 被 10 个模块引用，但它和索引生命周期
 * 没有关系。留在 `indexService.ts` 里会让那个文件无谓地膨胀。
 *
 * 所有默认值集中在这里，避免各处散落 `getConfiguration` 调用后出现
 * 「同一个设置在不同地方读到不同默认值」的分歧。
 */

import * as vscode from 'vscode';

import { DEFAULT_HIDDEN_PROPERTIES } from '../core/hiddenProperties';

/**
 * 编辑器内容变化的防抖时长。
 *
 * 250ms 是「打字停顿时长」与「索引及时性」的折中：
 * 太短会在连续输入时反复解析同一文件，太长会让刚写完的引用迟迟查不到。
 * 单文件解析约 0.3ms，所以即使防抖触发多次也不构成性能问题。
 */
export const INDEX_DEBOUNCE_MS = 250;

/** 配置读取小工具。 */
export function readConfig() {
	const config = vscode.workspace.getConfiguration('tineBlockRef');
	return {
		graphRoot: config.get<string>('graphRoot', '').trim(),
		/** 可选的多图谱显式根目录列表（向后兼容保留单数 `graphRoot`）。 */
		graphRoots: config
			.get<string[]>('graphRoots', [])
			.map((item) => item.trim())
			.filter((item) => item.length > 0),
		include: config.get<string[]>('include', ['pages/**/*.md', 'journals/**/*.md']),
		exclude: config.get<string[]>('exclude', [
			'logseq/**',
			'.tine-trash/**',
			'outline-assistant/**',
			'**/bak/**',
			'**/.recycle/**',
			'**/node_modules/**',
			'**/.git/**',
		]),
		maxDepth: config.get<number>('maxDepth', 3),
		maxOutputChars: config.get<number>('maxOutputChars', 20000),
		hoverPreviewLines: config.get<number>('hoverPreviewLines', 6),
		hideProperties: config.get<string[]>('hideProperties', [...DEFAULT_HIDDEN_PROPERTIES]),
		inlineRenderEnabled: config.get<boolean>('inlineRender.enabled', true),
		inlineRenderMode: config.get<string>('inlineRender.mode', 'activeLine'),
		enterSplitBlock: config.get<boolean>('enterSplitBlock', true),
		inlineRenderMaxTitleLength: config.get<number>('inlineRender.maxTitleLength', 60),
		inlineRenderShowMissing: config.get<boolean>('inlineRender.showMissing', true),
		renderStripHeadingMarks: config.get<boolean>('render.stripHeadingMarks', true),
		showIndexNotification: config.get<boolean>('showIndexNotification', true),
		backlinkStyle: config.get<string>('backlinks.style', 'inline'),
		backlinkPanelStyle: config.get<string>('backlinks.panel', 'html'),
		backlinkSubtreeLines: config.get<number>('backlinks.subtreeLines', 0),
		backlinkItemsPerPage: config.get<number>('backlinks.itemsPerPage', 20),
		backlinkPathDepth: config.get<number>('backlinks.pathDepth', 3),
	};
}
