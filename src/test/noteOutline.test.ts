/**
 * 笔记目录：标题/首行 + 行范围 + 引用数。
 *
 * 目录是「先看结构再精读」的入口，它算错任何一列都会让 AI 定位到错误的段落，
 * 而且错得很隐蔽——AI 读到的是别的章节，却以为读对了。
 */

import { describe, expect, it } from 'vitest';

import { parseMarkdown } from '../core/blockParser';
import { buildNoteOutline, outlineWasCollapsed, renderOutline } from '../core/noteOutline';

/** 构造一篇带多级标题与引用的笔记。 */
function note(lines: string[]): string {
	return lines.join('\n');
}

const UUID_A = '11111111-1111-1111-1111-111111111111';

const SAMPLE = note([
	'- # 第一节', //                 行 0
	'\t- 正文第一行', //             行 1
	'\t- 参见 ((11111111-1111-1111-1111-111111111111))', // 行 2
	'- ## 1.1 小节', //              行 3
	'\t- 小节内容 ((22222222-2222-2222-2222-222222222222))', // 行 4
	'- # 第二节', //                 行 5
	'\t- 这里没有引用', //           行 6
]);

describe('buildNoteOutline 基本结构', () => {
	it('只列标题块，行范围覆盖到下一个同级标题之前', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const entries = buildNoteOutline(parsed);

		expect(entries).toHaveLength(3);
		expect(entries.map((e) => e.level)).toEqual([1, 2, 1]);
		expect(entries[0]?.title).toBe('第一节');
	});

	it('父章节的结束行包含全部子章节（符合「读整节」的直觉）', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const entries = buildNoteOutline(parsed);

		const parent = entries[0];
		const child = entries[1];
		const nextSibling = entries[2];

		expect(parent?.startLine).toBe(0);
		// 父级到下一个同级标题之前结束。
		expect(parent?.endLine).toBe((nextSibling?.startLine ?? 0) - 1);
		// 子章节落在这个范围内。
		expect(child?.startLine).toBeGreaterThan(parent?.startLine ?? 0);
		expect(child?.endLine).toBeLessThanOrEqual(parent?.endLine ?? -1);
	});

	it('标题去掉 # 标记，行范围按 0-based 保存', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const entries = buildNoteOutline(parsed);

		expect(entries[0]?.title.startsWith('#')).toBe(false);
		expect(entries[0]?.startLine).toBe(0);
	});
});

describe('buildNoteOutline 引用计数', () => {
	it('父章节的引用数包含子章节（用户明确要求的口径）', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const entries = buildNoteOutline(parsed);

		// 第一节范围覆盖「$UUID_A 一处 + 1.1 里 UUID_B 一处」。
		expect(entries[0]?.referenceCount).toBe(2);
		// 1.1 只含自己那一处。
		expect(entries[1]?.referenceCount).toBe(1);
	});

	it('区分「重复引用同一块」与「引用不同块」', () => {
		const parsed = parseMarkdown(
			'x.md',
			note([
				'- # 重复引用',
				`\t- 第一次 (( ${UUID_A} ))`,
				`\t- 第二次 (( ${UUID_A} ))`,
			]),
		);
		const entries = buildNoteOutline(parsed);

		expect(entries[0]?.referenceCount).toBe(2);
		expect(entries[0]?.distinctReferenceCount).toBe(1);
	});

	it('引用落在章节范围之外时不计入该章节', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const entries = buildNoteOutline(parsed);

		// 第二节没有任何引用。
		expect(entries[2]?.referenceCount).toBe(0);
	});
});

describe('buildNoteOutline 无标题笔记', () => {
	it('没有标题时退化为块首行清单，仍然给出行范围', () => {
		const parsed = parseMarkdown(
			'x.md',
			note(['- 第一块', '\t- 子块一', '- 第二块', `  id:: ${UUID_A}`]),
		);
		const entries = buildNoteOutline(parsed);

		expect(entries.length).toBeGreaterThan(0);
		expect(entries.every((entry) => entry.kind === 'block')).toBe(true);
		expect(entries[0]?.title).toBe('第一块');
		expect(entries[0]?.endLine).toBeGreaterThanOrEqual(entries[0]?.startLine ?? 0);
	});

	it('fallbackToBlocks: false 时无标题笔记返回空目录', () => {
		const parsed = parseMarkdown('x.md', note(['- 第一块', '- 第二块']));
		expect(buildNoteOutline(parsed, { fallbackToBlocks: false })).toEqual([]);
	});
});

describe('buildNoteOutline 自适应折叠', () => {
	/** 造一篇有 N 个一级标题、每节带若干三级标题的笔记。 */
	function manyHeadings(sections: number, subsPerSection: number): string {
		const lines: string[] = [];
		for (let s = 0; s < sections; s++) {
			lines.push(`- # 第 ${s} 节`);
			for (let sub = 0; sub < subsPerSection; sub++) {
				lines.push(`\t- ### 第 ${s}.${sub} 小节`);
			}
		}
		return lines.join('\n');
	}

	it('标题不多时全部列出，不折叠', () => {
		const parsed = parseMarkdown('x.md', manyHeadings(3, 2));
		const entries = buildNoteOutline(parsed);

		// 3 + 6 = 9 个标题，低于默认阈值 40，应当全列。
		expect(entries).toHaveLength(9);
		expect(outlineWasCollapsed(parsed)).toBe(false);
	});

	it('标题很多时只列一二级，并标记被折叠过', () => {
		// 20 节 × 每节 3 个三级 = 80 个标题，超过阈值 40。
		const parsed = parseMarkdown('x.md', manyHeadings(20, 3));
		const entries = buildNoteOutline(parsed);

		// 只剩 20 个一级标题。
		expect(entries).toHaveLength(20);
		expect(entries.every((entry) => entry.level === 1)).toBe(true);
		expect(outlineWasCollapsed(parsed)).toBe(true);
	});

	it('显式 maxLevel 时按指定层级列出，且不算「被折叠」', () => {
		const parsed = parseMarkdown('x.md', manyHeadings(20, 3));
		const entries = buildNoteOutline(parsed, { maxLevel: 3 });

		// 20 个一级 + 60 个三级。
		expect(entries).toHaveLength(80);
		expect(outlineWasCollapsed(parsed, { maxLevel: 3 })).toBe(false);
	});

	it('collapseThreshold 可调，阈值以下不折叠', () => {
		const parsed = parseMarkdown('x.md', manyHeadings(5, 2));
		// 5 + 10 = 15 个标题；把阈值降到 10 就会折叠。
		expect(buildNoteOutline(parsed, { collapseThreshold: 100 })).toHaveLength(15);
		expect(buildNoteOutline(parsed, { collapseThreshold: 10 })).toHaveLength(5);
	});
});

describe('buildNoteOutline 章节范围与子树', () => {
	it('标题块在语法上嵌套更深时，范围要覆盖整个子树', () => {
		/**
		 * 真实笔记结构（信息差曝光.md）：
		 * 0  - ## 1.2 上级
		 * 1  \t\t- ### 1.2.3 目标      ← 缩进 8，是 1.2 的子块
		 * 2  \t\t\t- ### 2.3.1 子项    ← 缩进 12，是 1.2.3 的子块
		 * 3  \t\t\t- ### 2.3.2 子项
		 * 4  \t- ## 1.3 下一个         ← 缩进 4
		 *
		 * 按「标题语义」算，1.2.3 的边界是「下一个同级标题之前」= 行 1；
		 * 但它的块结构延伸到行 3。只给 1 会让两个子项整段丢失。
		 */
		const parsed = parseMarkdown(
			'x.md',
			[
				'- ## 1.2 上级',
				'\t\t- ### 1.2.3 目标',
				'\t\t\t- ### 2.3.1 子项',
				'\t\t\t- ### 2.3.2 子项',
				'\t- ## 1.3 下一个',
			].join('\n'),
		);

		const entries = buildNoteOutline(parsed);
		const target = entries.find((entry) => entry.title.includes('目标'));
		expect(target).toBeDefined();

		// 必须覆盖到实际子树的末行（行 3），而不是标题边界（行 1）。
		expect(target?.endLine).toBe(3);
	});

	it('常规章节（无深度嵌套）范围不受影响', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const entries = buildNoteOutline(parsed);

		// 第一节 0–4，第二节 5–6（SAMPLE 的结构）。
		expect(entries[0]?.startLine).toBe(0);
		expect(entries[2]?.startLine).toBe(5);
	});
});

describe('buildNoteOutline 折叠后的兜底', () => {
	it('标题全为三级且超过阈值时，回落到最浅层而不是返回空', () => {
		/**
		 * 极端情况：41 个标题、全部是 `###`。
		 * 自适应折叠会把 effectiveMaxLevel 设为 2，过滤掉所有 level 3，
		 * 若不兜底就会返回空数组——而调用方仍提示「只列到二级」，
		 * 用户看到的是「有内容但被折叠」，实际什么都没有。
		 */
		const allH3 = Array.from({ length: 41 }, (_unused, i) => `\t- ### 小节 ${i}`).join('\n');
		const parsed = parseMarkdown('x.md', allH3);

		const entries = buildNoteOutline(parsed);

		expect(entries.length).toBe(41);
		expect(entries.every((entry) => entry.level === 3)).toBe(true);
	});

	it('显式指定 maxLevel 时不兜底（尊重调用方的明确要求）', () => {
		const allH3 = Array.from({ length: 41 }, (_unused, i) => `\t- ### 小节 ${i}`).join('\n');
		const parsed = parseMarkdown('x.md', allH3);

		// 明确要 1 级，但全文没有 1 级标题 → 就该是空。
		expect(buildNoteOutline(parsed, { maxLevel: 1 })).toEqual([]);
	});
});

describe('buildNoteOutline 限制与渲染', () => {
	it('limit 生效', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		expect(buildNoteOutline(parsed, { limit: 2 })).toHaveLength(2);
	});

	it('渲染结果包含行范围（1-based）与引用数，可直接用于按行读', () => {
		const parsed = parseMarkdown('x.md', SAMPLE);
		const text = renderOutline(buildNoteOutline(parsed));

		// 行范围必须是 1-based，才能与 #blockRef 的参数语义对齐。
		expect(text).toContain('1–5');
		expect(text).toContain('第一节');
		expect(text).toContain('2 处引用');
	});

	it('没有引用时不渲染「0 处引用」，避免噪音', () => {
		const parsed = parseMarkdown('x.md', note(['- # 空章节', '\t- 没有引用']));
		const text = renderOutline(buildNoteOutline(parsed));

		expect(text).not.toContain('0 处引用');
	});
});
