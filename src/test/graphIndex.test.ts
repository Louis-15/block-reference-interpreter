/**
 * GraphIndex 的全量重建行为。
 *
 * 这里断言的都是「并发改造后仍然必须成立」的既有语义：
 * 顺序稳定、单文件失败不影响整次重建、计时口径正确。
 * 并发如果破坏了其中任何一条，表现都是很隐蔽的数据错乱，
 * 而不会是一个显眼的异常。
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

	it('listMs 计入总耗时，代表用户真实等待的时间', async () => {		const index = new GraphIndex();

		const stats = await index.rebuild(['a.md'], async () => '- 块', { listMs: 500 });

		// 用户等的是「枚举 + 读取 + 解析」，枚举发生在这一层之外，必须回填进来。
		expect(stats.listMs).toBe(500);
		expect(stats.elapsedMs).toBeGreaterThanOrEqual(500);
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

	it('并发读取下分项之和约等于总耗时，不会把重叠等待重复计入', async () => {
		const index = new GraphIndex();
		const files = Array.from({ length: 16 }, (_unused, i) => `f${i}.md`);

		const stats = await index.rebuild(files, async () => {
			await new Promise((resolve) => setTimeout(resolve, 15));
			return '- 块';
		});

		// 16 个文件各等 15ms：并发后墙钟读取应接近 15ms 而不是 240ms。
		// 若把每文件的等待累加，readMs 会远大于 elapsedMs，两者相加就爆炸。
		expect(stats.readMs).toBeLessThan(15 * files.length * 0.5);
		expect(stats.elapsedMs).toBeGreaterThanOrEqual(stats.readMs + stats.parseMs - 1);
		expect(stats.elapsedMs).toBeLessThan(stats.readMs + stats.parseMs + 50);
	});

	it('增量更新沿用上一次全量重建的计时，不会清零', async () => {
		const index = new GraphIndex();
		const stats = await index.rebuild(['a.md'], async () => '- 块 A', { listMs: 12 });

		index.updateFile('b.md', '- 块 B');

		const after = index.getStats();
		expect(after.fileCount).toBe(2);
		expect(after.readMs).toBe(stats.readMs);
		expect(after.parseMs).toBe(stats.parseMs);
		expect(after.listMs).toBe(stats.listMs);
	});
});

describe('GraphIndex 并发读取', () => {
	it('确实并发：串行 await 会让总耗时接近各文件延迟之和', async () => {
		const index = new GraphIndex();
		const files = Array.from({ length: 16 }, (_unused, i) => `f${i}.md`);
		const delayMs = 20;

		const startedAt = Date.now();
		await index.rebuild(files, async () => {
			await new Promise((resolve) => setTimeout(resolve, delayMs));
			return '- 块';
		});
		const elapsed = Date.now() - startedAt;

		// 16 个文件 × 20ms 串行 = 320ms。并发后应远低于它。
		// 阈值留足余量：只要不是串行，就不可能接近 320ms。
		expect(elapsed).toBeLessThan(delayMs * files.length * 0.5);
		expect(index.getStats().fileCount).toBe(files.length);
	});

	it('按传入顺序提交，重复 ID 的候选顺序不随完成顺序抖动', async () => {
		// 同一个 UUID 定义在两个文件里，构成重复 ID。
		const duplicateId = '22222222-2222-2222-2222-222222222222';
		const slow = ['- 慢文件里的块', `  id:: ${duplicateId}`].join('\n');
		const fast = ['- 快文件里的块', `  id:: ${duplicateId}`].join('\n');

		const index = new GraphIndex();
		await index.rebuild(['a-slow.md', 'b-fast.md'], async (filePath) => {
			// 故意让排在前面的文件更慢：若按完成顺序提交，顺序会反过来。
			await new Promise((resolve) => setTimeout(resolve, filePath === 'a-slow.md' ? 30 : 0));
			return filePath === 'a-slow.md' ? slow : fast;
		});

		const candidates = index.lookupBlocks(duplicateId).map((result) => result.location.path);
		expect(candidates).toEqual(['a-slow.md', 'b-fast.md']);
	});

	it('listFiles 的顺序与传入顺序一致', async () => {
		const index = new GraphIndex();
		const files = ['c.md', 'a.md', 'b.md'];

		await index.rebuild(files, async (filePath) => {
			// 让 c 最慢、a 最快，制造与传入顺序相反的完成顺序。
			await new Promise((resolve) => setTimeout(resolve, filePath === 'c.md' ? 20 : 0));
			return `- ${filePath}`;
		});

		expect(index.listFiles()).toEqual(files);
	});
});
