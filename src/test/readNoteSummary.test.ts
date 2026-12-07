/**
 * `blockNote` 的 summary 模式：每处引用给「首行 + 子块数 + 字符数」。
 *
 * 它的价值在于「一次看全」——不做展开，因此永远不会被输出预算截断。
 * 若这里退化成把整棵子树塞进来，就失去了存在意义。
 */

import { describe, expect, it } from 'vitest';

import { GraphIndex } from '../core/graphIndex';
import { getBlockTitle, measureSubtree } from '../core/render';

const UUID_A = '11111111-1111-1111-1111-111111111111';

/** 构造一个带引用与子块的索引。 */
async function buildIndex(files: Record<string, string>): Promise<GraphIndex> {
	const index = new GraphIndex();
	await index.rebuild(Object.keys(files), async (filePath) => files[filePath] ?? '');
	return index;
}

describe('summary 模式的数据基础', () => {
	it('能取到目标块首行、直接子块数与子树字符数', async () => {
		const index = await buildIndex({
			'a.md': [
				'- 目标块标题',
				`  id:: ${UUID_A}`,
				'\t- 子块一',
				'\t- 子块二',
			].join('\n'),
		});

		const candidates = index.lookupBlocks(UUID_A);
		expect(candidates).toHaveLength(1);

		const candidate = candidates[0]!;
		const block = candidate.parsed.blocks[candidate.blockIndex]!;

		expect(getBlockTitle(block.ownLines[0] ?? '')).toBe('目标块标题');
		expect(block.children).toHaveLength(2);

		const size = measureSubtree(candidate.parsed, candidate.blockIndex);
		expect(size.lines).toBeGreaterThan(0);
		expect(size.chars).toBeGreaterThan(0);
	});

	it('同一 UUID 多处定义时能报告重复数量', async () => {
		const index = await buildIndex({
			'a.md': ['- 第一处', `  id:: ${UUID_A}`].join('\n'),
			'b.md': ['- 第二处', `  id:: ${UUID_A}`].join('\n'),
		});

		expect(index.lookupBlocks(UUID_A)).toHaveLength(2);
	});

	it('悬空引用能被识别（目标块不存在）', async () => {
		const index = await buildIndex({
			'a.md': ['- 正文引用 ((33333333-3333-3333-3333-333333333333))'].join('\n'),
		});

		expect(index.lookupBlocks('33333333-3333-3333-3333-333333333333')).toHaveLength(0);
	});
});

describe('summary 模式相对 expand 的体积优势', () => {
	/** 造一个「大目标块」，用来验证 summary 不会把它整个塞进来。 */
	async function buildLargeTarget(): Promise<{ index: GraphIndex; bodyChars: number }> {
		const body = Array.from({ length: 60 }, (_unused, i) => `\t\t- 这是第 ${i} 行相当长的填充内容，用于撑大目标块的体积`).join('\n');
		const index = await buildIndex({
			'target.md': ['- 巨型目标块', `  id:: ${UUID_A}`, '\t- 子块组', body].join('\n'),
			'note.md': ['- 引用方 ((11111111-1111-1111-1111-111111111111))'].join('\n'),
		});
		const candidate = index.lookupBlocks(UUID_A)[0]!;
		return { index, bodyChars: measureSubtree(candidate.parsed, candidate.blockIndex).chars };
	}

	it('summary 只描述规模，字符数远小于目标块本身', async () => {
		const { index, bodyChars } = await buildLargeTarget();
		const candidate = index.lookupBlocks(UUID_A)[0]!;
		const block = candidate.parsed.blocks[candidate.blockIndex]!;

		// 模拟 summary 里一行描述的形状。
		const title = getBlockTitle(block.ownLines[0] ?? '');
		const size = measureSubtree(candidate.parsed, candidate.blockIndex);
		const line = `→ ${title} (${block.children.length} child blocks, ${size.chars} chars)`;

		expect(line.length).toBeLessThan(200);
		// 关键：描述行的体积与目标块大小无关。
		expect(line.length).toBeLessThan(bodyChars / 10);
	});

	it('多个引用时描述总量仍是线性的、可预测的', async () => {
		const files: Record<string, string> = {};
		const refLines: string[] = [];
		for (let i = 0; i < 30; i++) {
			const uuid = `${String(i).padStart(8, '0')}-0000-0000-0000-000000000000`;
			files[`t${i}.md`] = [`- 目标 ${i}`, `  id:: ${uuid}`].join('\n');
			refLines.push(`- 引用 ${i} (( ${uuid} ))`);
		}
		files['note.md'] = refLines.join('\n');

		const index = await buildIndex(files);

		// 30 处引用的 summary 描述应当远低于 2 万字符预算。
		let total = 0;
		for (let i = 0; i < 30; i++) {
			const uuid = `${String(i).padStart(8, '0')}-0000-0000-0000-000000000000`;
			const candidate = index.lookupBlocks(uuid)[0]!;
			const block = candidate.parsed.blocks[candidate.blockIndex]!;
			const size = measureSubtree(candidate.parsed, candidate.blockIndex);
			total += `→ ${getBlockTitle(block.ownLines[0] ?? '')} (${block.children.length} child blocks, ${size.chars} chars)`.length;
		}

		expect(total).toBeLessThan(6000);
	});
});
