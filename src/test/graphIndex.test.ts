/**
 * GraphIndex 的计时统计用例。
 *
 * 为什么要专门测计时：索引慢到底是 I/O 慢还是解析慢，决定了要不要做并发读取。
 * 如果两个字段的归因被写反、或者在增量更新时被清零，后续所有性能判断都会跑偏。
 */

import { describe, expect, it } from 'vitest';

import { GraphIndex } from '../core/graphIndex';

const UUID_A = '11111111-1111-1111-1111-111111111111';

describe('GraphIndex 计时统计', () => {
	it('读取与解析分开计时，人工延迟归入读取而不是解析', async () => {
		const index = new GraphIndex();
		const content = ['- 目标块', `  id:: ${UUID_A}`].join('\n');

		const stats = await index.rebuild(['a.md'], async () => {
			// 模拟一次跨进程读取往返。用 25ms 留出 Windows 定时器精度余量。
			await new Promise((resolve) => setTimeout(resolve, 25));
			return content;
		});

		expect(stats.fileCount).toBe(1);
		expect(stats.readMs).toBeGreaterThanOrEqual(20);
		// 解析两行文本不可能比 20ms 更久，用它验证两者的归因没有写反。
		expect(stats.parseMs).toBeLessThan(stats.readMs);
		// 两个分项是总耗时的子集，允许 1ms 的浮点误差。
		expect(stats.elapsedMs).toBeGreaterThanOrEqual(stats.readMs + stats.parseMs - 1);
	});

	it('单个文件读取失败时跳过该文件，不会中断整次重建', async () => {
		const index = new GraphIndex();

		const stats = await index.rebuild(['bad.md', 'good.md'], async (filePath) => {
			if (filePath === 'bad.md') {
				throw new Error('EACCES');
			}
			return '- 普通块';
		});

		expect(stats.fileCount).toBe(1);
		expect(stats.blockCount).toBe(1);
		expect(stats.readMs).toBeGreaterThanOrEqual(0);
	});

	it('增量更新沿用上一次全量重建的计时，不会清零', async () => {
		const index = new GraphIndex();
		const stats = await index.rebuild(['a.md'], async () => '- 块 A');

		index.updateFile('b.md', '- 块 B');

		const after = index.getStats();
		expect(after.fileCount).toBe(2);
		expect(after.readMs).toBe(stats.readMs);
		expect(after.parseMs).toBe(stats.parseMs);
	});
});
