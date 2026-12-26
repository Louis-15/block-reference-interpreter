/**
 * 单文件笔记信号提取与 `WeakMap` 懒缓存（零 `vscode` 依赖）。
 *
 * 独立自 `noteLinks.ts`：单文件层负责解析 `tags::`、`title::`、有效 `[[页面链接]]`、
 * 占位页与 Tine 系统页判定以及面包屑清洗；图谱层（`noteLinks.ts`）只负责快照组装与页面路由。
 */

import * as path from 'node:path';

import { isBlankLine, parseSourceBlockLine } from './blockLine';
import { getOpeningFenceState, isClosingFence, skipInlineCodeSpan, type MarkdownFenceState } from './fence';
import {
	buildHiddenPropertySet,
	DEFAULT_HIDDEN_PROPERTIES,
	normalizePropertyKey,
} from './hiddenProperties';
import { isPathWithinRoot } from './multiGraph';
import { parsePageTags } from './pageTags';
import { getPageTitle } from './pageTitle';
import { stripReferenceMarks } from './refText';
import type { ParsedFile } from './types';

/** 图谱配置目录名（全小写无点号，硬编码排除出笔记索引与检索）。 */
export const ASSISTANT_DIR_NAME = 'outline-assistant';

/** 单条 `[[页面链接]]` 命中记录。 */
export interface WikiLinkOccurrence {
	/** 归一化前的目标页名（已截去 `|别名` / `#小节` 后缀）。 */
	targetName: string;
	/** 用于映射与对比的归一化键（`___` → `/`、小写）。 */
	targetKey: string;
	/** 0-based 原始行号。 */
	line: number;
	/** 所属块下标；块外为 -1。 */
	blockIndex: number;
	/** 同行跟在链接后的简短行内备注（若存在）。 */
	note?: string;
}

/** 单份 `ParsedFile` 的懒缓存信号。 */
export interface FileNoteSignals {
	/** 页面前言区 `tags::`。 */
	tags: string[];
	/** 页面前言区 `title::`（若有）。 */
	title?: string;
	/** 有效 `[[页面链接]]`（已跳过代码围栏、行内代码、`$color`/`_color` 高亮与 `#锚点`）。 */
	wikiLinks: WikiLinkOccurrence[];
	/** 正文中引用的全部块 UUID（小写去重）。 */
	refUuids: Set<string>;
	/** 是否为空白或仅含空 `-` 行的占位页。 */
	isPlaceholder: boolean;
	/** 去掉前言区属性、常见块属性、围栏代码、高亮标记与空白后的有效正文字符数。 */
	bodyCharCount: number;
	/** 是否为 Tine 系统页（如 `tine/favorites:: true`、`tine.tag-table:: true`）。 */
	isSystemPage: boolean;
	/** 去除了后缀的文件短名（已把 `___` 还原为 `/`）。 */
	fileStem: string;
}

/** 单文件 `WeakMap` 缓存：文件更新生成新 `ParsedFile` 时自动失效回收。 */
const signalCache = new WeakMap<ParsedFile, FileNoteSignals>();

/**
 * 判断路径是否落在 `<graphRoot>/outline-assistant/` 下（大小写无关硬编码排除）。
 *
 * 显式接受可选 `platform`（默认 `process.platform`），与 `multiGraph.ts` 保持一致，
 * 使跨平台单测可在 Linux CI 上精确验证 Windows 盘符大小写与反斜杠路径。
 */
export function isAssistantConfigPath(
	filePath: string,
	graphRoot?: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (graphRoot) {
		if (!isPathWithinRoot(filePath, graphRoot, platform)) {
			return false;
		}
		const pathApi = platform === 'win32' ? path.win32 : path.posix;
		const rel = pathApi.relative(
			platform === 'win32' ? graphRoot.toLowerCase() : graphRoot,
			platform === 'win32' ? filePath.toLowerCase() : filePath,
		).replace(/\\/g, '/').toLowerCase();
		return rel === ASSISTANT_DIR_NAME || rel.startsWith(`${ASSISTANT_DIR_NAME}/`);
	}
	const normalized = filePath.replace(/\\/g, '/').toLowerCase();
	return normalized.includes(`/${ASSISTANT_DIR_NAME}/`) || normalized.startsWith(`${ASSISTANT_DIR_NAME}/`);
}

/** 归一化页面名键：兼容 Tine `___` ↔ `/` 编码与 ASCII 大小写。 */
export function normalizePageKey(name: string): string {
	return name.trim().replace(/___/g, '/').replace(/\\/g, '/').toLowerCase();
}

/** 从文件名提取短名（去掉 `.md` 并将 `___` 还原为 `/`）。 */
export function extractFileStem(filePath: string): string {
	const base = path.basename(filePath);
	const withoutExt = base.toLowerCase().endsWith('.md') ? base.slice(0, -3) : base;
	return withoutExt.replace(/___/g, '/');
}

/** 清洗面包屑与路径文本：剥离高亮标记、块引用外壳与 `[[ ]]` 链接外壳。 */
export function cleanBreadcrumbText(text: string): string {
	return stripReferenceMarks(text)
		// 先剥高亮颜色前缀（如 `[[$red]]==文字==` → `文字`）。
		.replace(/\[\[\s*[$_][A-Za-z0-9_-]+\s*\]\]\s*==([\s\S]*?)==/g, '$1')
		.replace(/\[\[\s*[$_][A-Za-z0-9_-]+\s*\]\]/g, '')
		// `[[页面|别名]]` 取别名，`[[页面#小节]]` 取页名，`[[页面]]` 取页名。
		.replace(/\[\[([^[\]]+)\]\]/g, (_, inner: string) => {
			const pipeIdx = inner.indexOf('|');
			if (pipeIdx >= 0) {
				return inner.slice(pipeIdx + 1).trim();
			}
			const hashIdx = inner.indexOf('#');
			return (hashIdx >= 0 ? inner.slice(0, hashIdx) : inner).trim();
		})
		.replace(/==([^=]+)==/g, '$1')
		.replace(/\s+/g, ' ')
		.trim();
}

/** 从 `[[...]]` 内部文本提取目标页名；高亮伪链接或纯锚点返回 undefined。 */
function parseWikiTarget(rawInner: string): string | undefined {
	let target = rawInner.trim();
	if (!target || target.startsWith('$') || target.startsWith('_') || target.startsWith('#')) {
		return undefined;
	}
	const pipeIdx = target.indexOf('|');
	if (pipeIdx >= 0) {
		target = target.slice(0, pipeIdx).trim();
	}
	const hashIdx = target.indexOf('#');
	if (hashIdx >= 0) {
		target = target.slice(0, hashIdx).trim();
	}
	if (!target || target.startsWith('$') || target.startsWith('_')) {
		return undefined;
	}
	return target;
}

/** 提取紧邻 `[[目标]]` 后面的简短行内备注（如 `（谍战）` 或 `— 说明`）。 */
function extractInlineNote(line: string, afterIndex: number): string | undefined {
	const rest = line.slice(afterIndex).trim();
	if (!rest) {
		return undefined;
	}
	const parenMatch = /^[（(]([^）)]+)[）)]/.exec(rest);
	if (parenMatch && parenMatch[1]) {
		return parenMatch[1].trim();
	}
	if (rest.startsWith('[[') || rest.startsWith('((')) {
		return undefined;
	}
	const cleaned = cleanBreadcrumbText(rest.replace(/^[:：—–-]+\s*/, ''));
	return cleaned && cleaned.length <= 60 ? cleaned : undefined;
}

/** 判定前言区是否声明了 Tine 系统页属性（按 `normalizePropertyKey` 归一化比较）。 */
function detectSystemPage(pageProperties: readonly string[]): boolean {
	for (const line of pageProperties) {
		const idx = line.indexOf('::');
		if (idx <= 0) {
			continue;
		}
		const key = normalizePropertyKey(line.slice(0, idx));
		const value = line.slice(idx + 2).trim().toLowerCase();
		if ((key === 'tine/favorites' || key === 'tine.tag-table') && value === 'true') {
			return true;
		}
	}
	return false;
}

/** 判定文件是否为占位页（完全空白，或去掉前言区属性后仅剩空 `-` 行）。 */
function detectPlaceholder(parsed: ParsedFile): boolean {
	if (parsed.blocks.length === 0) {
		return true;
	}
	for (const block of parsed.blocks) {
		const firstLine = block.ownLines[0] ?? '';
		const info = parseSourceBlockLine(firstLine);
		if (info) {
			if (info.content.trim().length > 0) {
				return false;
			}
		} else if (!isBlankLine(firstLine)) {
			return false;
		}
		for (let i = 1; i < block.ownLines.length; i++) {
			if (!isBlankLine(block.ownLines[i] ?? '')) {
				return false;
			}
		}
	}
	return true;
}

/** 判定正文字符统计时应跳过的默认隐藏/结构属性键集合（缓存复用）。 */
const DEFAULT_BODY_SKIP_PROPS = buildHiddenPropertySet([
	...DEFAULT_HIDDEN_PROPERTIES,
	'id',
	'collapsed',
	'heading',
]);

/**
 * 统计去掉前言区属性、隐藏/结构块属性、围栏代码、高亮外壳与空白后的有效正文字符数。
 * 用途：为「概念桥梁（少量内容且被多篇引用）」提供稳定、不随换行和标签行漂移的正文长度指标。
 */
function computeBodyCharCount(parsed: ParsedFile, isPlaceholder: boolean): number {
	if (isPlaceholder) {
		return 0;
	}
	let total = 0;
	let fence: MarkdownFenceState | null = null;
	// 仅跳过页面前言区占用的开头行（parsed.blocks 从正文开始，但防御性校验行属性）。
	for (const block of parsed.blocks) {
		for (const rawLine of block.ownLines) {
			if (fence) {
				if (isClosingFence(rawLine, fence)) {
					fence = null;
				}
				continue;
			}
			const opening = getOpeningFenceState(rawLine);
			if (opening) {
				fence = opening;
				continue;
			}
			if (isBlankLine(rawLine)) {
				continue;
			}
			const propMatch = /^\s*([A-Za-z0-9_./-]+)::(?:\s|$)/.exec(rawLine);
			if (propMatch && propMatch[1] && DEFAULT_BODY_SKIP_PROPS.has(normalizePropertyKey(propMatch[1]))) {
				continue;
			}
			const stripped = rawLine
				.replace(/^[ \t]*-[ \t]*/, '')
				.replace(/\[\[\s*[$_][A-Za-z0-9_-]+\s*\]\]/g, '')
				.replace(/==/g, '')
				.replace(/\s+/g, '');
			total += stripped.length;
		}
	}
	return total;
}

/** 预计算每行所属的块下标（O(lines)）。 */
function buildLineToBlockIndex(parsed: ParsedFile): number[] {
	const map = new Array<number>(parsed.lines.length).fill(-1);
	for (let i = 0; i < parsed.blocks.length; i++) {
		const block = parsed.blocks[i];
		if (!block) {
			continue;
		}
		for (let offset = 0; offset < block.ownLines.length; offset++) {
			const lineNum = block.startLine + offset;
			if (lineNum >= 0 && lineNum < map.length) {
				map[lineNum] = i;
			}
		}
	}
	return map;
}

/** 提取并缓存单份 `ParsedFile` 的笔记信号。 */
export function getFileNoteSignals(parsed: ParsedFile): FileNoteSignals {
	const cached = signalCache.get(parsed);
	if (cached) {
		return cached;
	}

	const wikiLinks: WikiLinkOccurrence[] = [];
	const lineToBlock = buildLineToBlockIndex(parsed);
	let fence: MarkdownFenceState | null = null;

	for (let lineNum = 0; lineNum < parsed.lines.length; lineNum++) {
		const line = parsed.lines[lineNum] ?? '';
		if (fence) {
			if (isClosingFence(line, fence)) {
				fence = null;
			}
			continue;
		}
		const opening = getOpeningFenceState(line);
		if (opening) {
			fence = opening;
			continue;
		}

		// 逐字符扫描以正确跳过行内代码跨度，并提取 `[[...]]`。
		let pos = 0;
		while (pos < line.length) {
			if (line[pos] === '`') {
				pos = skipInlineCodeSpan(line, pos);
				continue;
			}
			if (line[pos] === '[' && line[pos + 1] === '[') {
				const closeIdx = line.indexOf(']]', pos + 2);
				if (closeIdx === -1) {
					break;
				}
				const inner = line.slice(pos + 2, closeIdx);
				if (!inner.includes('[')) {
					const targetName = parseWikiTarget(inner);
					if (targetName) {
						wikiLinks.push({
							targetName,
							targetKey: normalizePageKey(targetName),
							line: lineNum,
							blockIndex: lineToBlock[lineNum] ?? -1,
							note: extractInlineNote(line, closeIdx + 2),
						});
					}
				}
				pos = closeIdx + 2;
				continue;
			}
			pos += 1;
		}
	}

	const refUuids = new Set<string>();
	for (const ref of parsed.references) {
		refUuids.add(ref.uuid.toLowerCase());
	}

	const isPlaceholder = detectPlaceholder(parsed);
	const signals: FileNoteSignals = {
		tags: parsePageTags(parsed),
		title: getPageTitle(parsed),
		wikiLinks,
		refUuids,
		isPlaceholder,
		bodyCharCount: computeBodyCharCount(parsed, isPlaceholder),
		isSystemPage: detectSystemPage(parsed.pageProperties),
		fileStem: extractFileStem(parsed.path),
	};

	signalCache.set(parsed, signals);
	return signals;
}
