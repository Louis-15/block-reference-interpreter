/**
 * 按行读笔记片段。
 *
 * 这条路径是「先看目录再精读」能落地的关键：目录给的是行范围，
 * 而旧接口只认 UUID。切错范围会让 AI 读到别的章节却以为读对了。
 */

import { describe, expect, it } from 'vitest';

import { parseMarkdown } from '../core/blockParser';
import { buildExpandedNoteWithBudget } from '../core/expandNote';
import { sliceLines } from '../core/lineSlice';

const UUID_A = '11111111-1111-1111-1111-111111111111';

/**
 * 行号对照：
 * 0  - # 第一节
 * 1  \t- 正文
 * 2  \t- 参见 ((uuid))
 * 3  - # 第二节
 * 4  \t- 第二节内容
 */
const SAMPLE = [
	'- # 第一节',
	'\t- 正文',
	`\t- 参见 (( ${UUID_A} ))`,
	'- # 第二节',
	'\t- 第二节内容',
].join('\n');

describe('sliceLines 基本行为', () => {
	it('按请求范围返回行与范围内的引用', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const slice = sliceLines(parsed, 0, 2);

		expect(slice.startLine).toBe(0);
		expect(slice.endLine).toBe(2);
		expect(slice.lines).toHaveLength(3);
		expect(slice.references).toHaveLength(1);
		expect(slice.references[0]?.uuid).toBe(UUID_A);
	});

	it('范围之外的引用不会混进来', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const slice = sliceLines(parsed, 3, 4);

		expect(slice.references).toHaveLength(0);
		expect(slice.lines.join('\n')).toContain('第二节内容');
	});
});

describe('sliceLines 与 expandNote 的坐标系', () => {
	/**
	 * 这组用例覆盖 0.5.6 的一个静默缺陷：
	 * `sliceLines` 曾返回【原文件绝对行号】，而 `buildExpandedNoteWithBudget`
	 * 按【切片内 0-based 下标】遍历，导致起始行非 0 时范围内的引用
	 * **一处也展不开**，且不报任何错。
	 */
	function expandSlice(lines: readonly string[], refs: Parameters<typeof buildExpandedNoteWithBudget>[0]['references']) {
		return buildExpandedNoteWithBudget(
			{ lines, references: refs },
			{ includeHeader: false, resolve: () => '【展开内容】' },
		);
	}

	it('起始行非 0 时，切片里的引用能真的被展开', () => {
		// 引用在行 2，请求 1–4（起始行非 0）——这是当初漏测的场景。
		const parsed = parseMarkdown('x.md', SAMPLE);
		const slice = sliceLines(parsed, 1, 4);

		const result = expandSlice(slice.lines, slice.references);

		expect(result.expandedCount).toBe(1);
		expect(result.text).toContain('【展开内容】');
	});

	it('references 的行号是切片相对坐标（0 = 切片第一行）', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const slice = sliceLines(parsed, 1, 4);

		// 原文件第 2 行 → 切片内第 1 行。
		expect(slice.references).toHaveLength(1);
		expect(slice.references[0]?.line).toBe(1);
	});

	it('absoluteReferences 保留原文件行号，供调用方展示', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const slice = sliceLines(parsed, 1, 4);

		expect(slice.absoluteReferences).toHaveLength(1);
		expect(slice.absoluteReferences[0]?.line).toBe(2);
	});

	it('从第 0 行开始切时两个坐标系重合，行为不变', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const slice = sliceLines(parsed, 0, 2);

		expect(slice.references[0]?.line).toBe(slice.absoluteReferences[0]?.line);
		const result = expandSlice(slice.lines, slice.references);
		expect(result.expandedCount).toBe(1);
	});

	it('多处引用全部落在切片相对坐标上', () => {
		const multi = [
			'- 第一行',
			`- 引用 A (( ${UUID_A} ))`,
			'- 中间行',
			`- 引用 B (( 22222222-2222-2222-2222-222222222222 ))`,
			'- 末行',
		].join('\n');
		const parsed = parseMarkdown('y.md', multi);
		const slice = sliceLines(parsed, 1, 3);

		expect(slice.references).toHaveLength(2);
		// 绝对行号 1、3 → 相对行号 0、2。
		expect(slice.references.map((r) => r.line)).toEqual([0, 2]);
		expect(slice.absoluteReferences.map((r) => r.line)).toEqual([1, 3]);

		const result = expandSlice(slice.lines, slice.references);
		expect(result.expandedCount).toBe(2);
	});
});

describe('sliceLines 块边界对齐', () => {
	it('范围落在续行中间时向上扩到块首行，避免切出半截块', () => {
		// 行 1、2 同属一个多行块；只请求行 2 应扩到块首行。
		const multiLine = ['- 块首行', '  续行一', '  续行二', '- 下一块'].join('\n');
		const parsed = parseMarkdown('x.md', multiLine);

		const slice = sliceLines(parsed, 2, 2);

		expect(slice.expanded).toBe(true);
		expect(slice.startLine).toBe(0);
		// 不会把「下一块」带进来。
		expect(slice.lines.join('\n')).not.toContain('下一块');
	});

	it('祖先块覆盖全文时也不会把范围撑大（真实库踩过的回归）', () => {
		/**
		 * 复现真实笔记的结构：
		 * 0  - # 12 大章节          ← 祖先，覆盖到文件末
		 * 1    \t- 前言
		 * 2  \t- ## 12.2 小节
		 * 3  \t\t- ### 12.2.3 目标   ← 用户要这一节
		 * 4  \t\t\t- 目标内容
		 * 5  \t- ## 12.4 另一个小节
		 * 6  \t\t- 别的内容
		 *
		 * 请求「行 3–4」时，若按「父块重叠就吞下整个 endLine」处理，
		 * 结果会变成 0–6（整章）；正确结果应只覆盖 3–4。
		 */
		const parsed = parseMarkdown(
			'x.md',
			[
				'- # 12 大章节',
				'\t- 前言',
				'\t- ## 12.2 小节',
				'\t\t- ### 12.2.3 目标',
				'\t\t\t- 目标内容',
				'\t- ## 12.4 另一个小节',
				'\t\t- 别的内容',
			].join('\n'),
		);

		const slice = sliceLines(parsed, 3, 4);

		expect(slice.startLine).toBe(3);
		expect(slice.endLine).toBe(4);
		// 关键断言：绝不能把 12.4 的内容带进来。
		expect(slice.lines.join('\n')).not.toContain('别的内容');
	});

	it('expandToBlockBoundary: false 时严格按请求切', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const slice = sliceLines(parsed, 2, 2, { expandToBlockBoundary: false });

		expect(slice.expanded).toBe(false);
		expect(slice.startLine).toBe(2);
		expect(slice.endLine).toBe(2);
		expect(slice.lines).toHaveLength(1);
	});
});

describe('sliceLines 容错', () => {
	it('起止行写反时自动交换', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const slice = sliceLines(parsed, 4, 0);

		expect(slice.startLine).toBe(0);
		expect(slice.endLine).toBeGreaterThanOrEqual(4);
	});

	it('超出文件末尾时夹到最后一页，不抛异常', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const slice = sliceLines(parsed, 0, 9999);

		expect(slice.endLine).toBe(parsed.lines.length - 1);
	});

	it('起始行超出文件时返回空结果', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const slice = sliceLines(parsed, 9999, 9999);

		expect(slice.lines).toHaveLength(0);
		expect(slice.references).toHaveLength(0);
	});

	it('空文件不会崩溃（解析器把空内容视为 1 个空行）', () => {
		const parsed = parseMarkdown('x.md', '');
		const slice = sliceLines(parsed, 0, 0);

		// splitLines 对空字符串返回 ['']，所以切片里是一行空内容而不是零行。
		// 关键是「不抛异常、不越界」，而不是行数为 0。
		expect(slice.lines.length).toBeLessThanOrEqual(1);
		expect(slice.references).toHaveLength(0);
	});
});

describe('sliceLines 与目录配合', () => {
	it('目录给出的行范围可以直接用于切片，且引用数一致', () => {
		// 这里只验证「行范围 → 切片引用数」这条链路，
		// 目录本身的正确性由 noteOutline.test.ts 覆盖。
		const parsed = parseMarkdown('x.md', SAMPLE);
		const slice = sliceLines(parsed, 0, 2);

		expect(slice.references).toHaveLength(parsed.references.filter((h) => h.line <= 2).length);
	});
});
