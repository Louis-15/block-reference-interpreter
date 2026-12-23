/**
 * 多图谱跨库协作与边界隔离测试（纯 Node，零 `vscode` 依赖）。
 *
 * 端到端验证两个真实独立的 `GraphIndex`（如「理论库」与「小说库」）同时加载时的行为：
 * - 联合搜索可命中两库并正确生成带 `[图谱名]` 前缀的展示路径
 * - 同名文件夹（`work/notes` vs `personal/notes`）自动消歧
 * - 审计与展开严格隔离在所属图谱内（另一图谱的块仍报 `dangling-reference`，不会冒充本库有效引用）
 * - 跨图谱判定能准确区分同图谱与跨图谱链接
 * - `formatMultiGraphDisplayPath` 单图谱无前缀、多图谱有前缀
 */

import { describe, expect, it } from 'vitest';

import { parseMarkdown } from '../core/blockParser';
import { searchBlocks } from '../core/blockSearch';
import { routeGraphFile } from '../core/graphFileRouter';
import { GraphIndex } from '../core/graphIndex';
import { formatMultiGraphDisplayPath, normalizeGraphKey } from '../core/multiGraph';
import { auditReferences } from '../core/refAudit';
import { resolveBlock } from '../core/resolve';

const UUID_THEORY = '11111111-1111-4111-8111-111111111111';
const UUID_NOVEL = '22222222-2222-4222-8222-222222222222';

function createSampleGraphs() {
	const theoryRoot = 'D:\\vaults\\theory';
	const novelRoot = 'D:\\vaults\\novel';
	const roots = [theoryRoot, novelRoot];

	const theoryContent = `- 节奏控制\n  id:: ${UUID_THEORY}\n  - 快慢交替\n`;
	const novelContent = `- 第1章 冲突\n  id:: ${UUID_NOVEL}\n  - 误引理论库 ((${UUID_THEORY}))\n`;

	const theoryIndex = new GraphIndex();
	theoryIndex.updateFile(`${theoryRoot}\\pages\\shared.md`, theoryContent);

	const novelIndex = new GraphIndex();
	novelIndex.updateFile(`${novelRoot}\\pages\\shared.md`, novelContent);

	const existing = new Set([
		`${theoryRoot}\\pages\\shared.md`,
		`${novelRoot}\\pages\\shared.md`,
	]);

	return { theoryRoot, novelRoot, roots, theoryIndex, novelIndex, novelContent, existing };
}

describe('多图谱端到端隔离与联合查询', () => {
	it('联合搜索可同时命中两库并标注各自 [图谱名] 前缀', () => {
		const { theoryRoot, novelRoot, roots, theoryIndex, novelIndex } = createSampleGraphs();
		const handles = [
			{ root: theoryRoot, index: theoryIndex },
			{ root: novelRoot, index: novelIndex },
		];

		const hits = handles.flatMap((handle) =>
			searchBlocks(handle.index, { query: '节奏', limit: 10 }).map((hit) =>
				formatMultiGraphDisplayPath(hit.path, handle.root, true, roots, 'win32'),
			),
		);
		expect(hits).toEqual(['[theory] pages/shared.md']);

		const novelHits = handles.flatMap((handle) =>
			searchBlocks(handle.index, { query: '冲突', limit: 10 }).map((hit) =>
				formatMultiGraphDisplayPath(hit.path, handle.root, true, roots, 'win32'),
			),
		);
		expect(novelHits).toEqual(['[novel] pages/shared.md']);
	});

	it('同名相对路径冲突返回 ambiguous，必须显式消歧后才可路由', () => {
		const { roots, novelRoot, existing } = createSampleGraphs();
		const conflict = routeGraphFile({
			rawFilePath: 'pages/shared.md',
			roots,
			exists: (p) => existing.has(p),
			platform: 'win32',
		});
		expect(conflict.kind).toBe('ambiguous');

		const scoped = routeGraphFile({
			rawFilePath: 'pages/shared.md',
			requestedGraphRoot: 'novel',
			roots,
			exists: (p) => existing.has(p),
			platform: 'win32',
		});
		expect(scoped.kind).toBe('ok');
		if (scoped.kind === 'ok') {
			expect(scoped.graphRoot).toBe(novelRoot);
		}
	});

	it('审计与展开严格隔离：另一图谱的 UUID 仍报悬空引用且不串库渲染', () => {
		const { novelRoot, theoryIndex, novelIndex, novelContent } = createSampleGraphs();
		const parsed = parseMarkdown(`${novelRoot}\\pages\\shared.md`, novelContent);

		// 小说库审计不得把理论库中的 UUID 当作本库有效引用。
		const audit = auditReferences(parsed, novelIndex);
		expect(audit.ok).toBe(false);
		expect(audit.errors.some((e) => e.code === 'dangling-reference' && e.uuid === UUID_THEORY)).toBe(true);

		// 小说库展开应报未找到，而理论库中确实存在该块（可供工具附加跨库提示）。
		expect(resolveBlock(novelIndex, UUID_THEORY).notFound).toBe(true);
		expect(resolveBlock(theoryIndex, UUID_THEORY).notFound).toBe(false);
	});

	it('跨图谱链接判定：仅当归一化根目录相同时才允许建立引用', () => {
		const { theoryRoot, novelRoot } = createSampleGraphs();
		expect(normalizeGraphKey(theoryRoot, 'win32')).not.toBe(
			normalizeGraphKey(novelRoot, 'win32'),
		);
		expect(normalizeGraphKey('D:\\vaults\\novel\\', 'win32')).toBe(
			normalizeGraphKey('d:/vaults/novel', 'win32'),
		);
	});
});
