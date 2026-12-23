/**
 * 页面级标签（`tags::`）解析与归一化纯模块（零 `vscode` 依赖）。
 *
 * 约定与真实笔记库基线对齐（参见 docs/cross-note-retrieval-plan.md）：
 * - 仅读取前言区（`parsed.pageProperties`，即第一个块之前）的 `tags::` 行，不扫块级标签；
 * - 多标签分隔符同时兼容半角 `,` 与全角 `，`，**绝不**按 `、`、空格或分号切分，
 *   否则 `喜剧、笑点` 这类真实存在的单标签会被误拆成两个标签；
 * - 归一化顺序固定为：trim → 外层成对引号 → 前导 `#` → 成对 `[[ ]]` → trim，
 *   且**绝不剥中文括号 `（…）`**，以免误伤合法标签名。
 */

import type { ParsedFile } from './types';

/** 前言区 `tags::` 属性行匹配（大小写不敏感）。 */
const PAGE_TAGS_LINE_REGEX = /^\s*tags::[ \t]*(.*)$/i;

/** 疑似误用分隔符检测（顿号、中文/英文分号、竖线或空白）。 */
const SUSPECTED_BAD_SEPARATOR_REGEX = /[、;；|\s]+/;

/**
 * 归一化单个标签名。
 *
 * 剥离顺序必须固定：先去空白和外层引号，再剥 `#`，再剥成对 `[[ ]]`，最后再 trim。
 * 若先剥 `[[ ]]` 再剥 `#`，`#[[foo]]` 或 `"#foo"` 这类手写形态就会留下残留符号。
 *
 * 边界约束：
 * - 不剥中文括号 `（…）`；
 * - 仅在首尾成对匹配时剥引号（`"..."` / `'...'`）或 `[[...]]`，避免截断不完整的名字。
 */
export function normalizeTagName(raw: string): string {
	let value = raw.trim();
	// 剥离成对的外层引号（允许重复包裹，如 `"'foo'"`）。
	while (
		value.length >= 2 &&
		((value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'")))
	) {
		value = value.slice(1, -1).trim();
	}

	// 剥离前导 `#`（可能带多个连续 `#`），注意不碰正文中部的 `#`。
	if (value.startsWith('#')) {
		value = value.replace(/^#+/, '').trim();
	}

	// 剥离成对的 `[[...]]`，同样仅剥外层且保留内部可能的中文括号。
	while (value.startsWith('[[') && value.endsWith(']]') && value.length > 4) {
		value = value.slice(2, -2).trim();
	}

	// 再检查一次前导 `#`，兼容 `[[#标签]]` 的写法。
	if (value.startsWith('#')) {
		value = value.replace(/^#+/, '').trim();
	}

	return value.trim();
}

/**
 * 生成用于大小写无关比较的标签键。
 *
 * 中文标签不受影响，ASCII 标签（如 `POV` vs `pov`）归为同一键以便去重与差异体检。
 */
export function toTagKey(tag: string): string {
	return normalizeTagName(tag).toLowerCase();
}

/**
 * 把 `tags::` 右侧的值按半角 `,` 与全角 `，` 切分并归一化。
 *
 * 刻意不按 `、`、空格或分号切分：`喜剧、笑点` 是真实库里的单个标签名；
 * 若遇到疑似误用分隔符的标签，由 `hasSuspectedBadSeparator` 配合 `tag-tree.md` 做体检提示，
 * 而不是在解析层擅自拆坏数据。
 */
export function splitTagValue(rawValue: string): string[] {
	const parts = rawValue.split(/[,，]/);
	const result: string[] = [];
	const seen = new Set<string>();

	for (const part of parts) {
		const normalized = normalizeTagName(part);
		if (!normalized) {
			continue;
		}
		const key = normalized.toLowerCase();
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		result.push(normalized);
	}

	return result;
}

/**
 * 提取一篇笔记前言区的全部页面标签。
 *
 * 规则：
 * - 多行 `tags::` 会合并（按出现顺序保留首次出现的原始大小写形态）；
 * - 大小写无关去重；
 * - 仅扫描 `parsed.pageProperties`，块内 `tags::` 不计入。
 */
export function parsePageTags(parsed: ParsedFile): string[] {
	const result: string[] = [];
	const seen = new Set<string>();

	for (const line of parsed.pageProperties) {
		const match = PAGE_TAGS_LINE_REGEX.exec(line);
		if (!match) {
			continue;
		}
		const value = match[1] ?? '';
		for (const tag of splitTagValue(value)) {
			const key = tag.toLowerCase();
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			result.push(tag);
		}
	}

	return result;
}

/**
 * 判断某个标签是否疑似误用了分隔符（如把两个标签写成 `A、B` 或 `A B`）。
 *
 * 关键豁免：若该标签已经登记在 `tag-tree.md` 中（例如 `喜剧、笑点`），
 * 说明它是用户确认过的单个合法标签，直接返回 false 不报警。
 */
export function hasSuspectedBadSeparator(
	tag: string,
	knownTagKeys?: ReadonlySet<string>,
): boolean {
	const normalized = normalizeTagName(tag);
	if (!normalized) {
		return false;
	}
	if (knownTagKeys && knownTagKeys.has(normalized.toLowerCase())) {
		return false;
	}
	return SUSPECTED_BAD_SEPARATOR_REGEX.test(normalized);
}
