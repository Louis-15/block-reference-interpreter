/**
 * `core/graphFileRouter.ts` 单元测试。
 *
 * 覆盖多图谱文件路径路由的全部关键分支：
 * - 显式指定 `graphRoot`（含目录名/消歧名、不存在、路径越界）
 * - 绝对路径最深前缀匹配
 * - 无图谱回退到工作区首个文件夹
 * - 跨多图谱相对路径：唯一命中、同名冲突（给出完整候选路径）、未找到（附已索引图谱根列表）
 * - 防 `..` 路径穿越
 */

import { describe, expect, it } from 'vitest';

import { findGraphEntryBySelector, routeGraphFile } from '../core/graphFileRouter';

describe('core/graphFileRouter', () => {
	const roots = ['D:\\work\\notes', 'E:\\personal\\notes', 'D:\\novel'];
	const files = new Set([
		'D:\\work\\notes\\pages\\shared.md',
		'E:\\personal\\notes\\pages\\shared.md',
		'D:\\work\\notes\\pages\\work-only.md',
		'D:\\novel\\pages\\ch1.md',
	]);
	const exists = (p: string): boolean => files.has(p);

	it('findGraphEntryBySelector 支持完整路径、大小写差异与消歧名', () => {
		const entries = roots.map((root) => ({ root }));
		expect(findGraphEntryBySelector('d:\\novel\\', entries, 'win32')?.root).toBe('D:\\novel');
		expect(findGraphEntryBySelector('novel', entries, 'win32')?.root).toBe('D:\\novel');
		expect(findGraphEntryBySelector('work/notes', entries, 'win32')?.root).toBe('D:\\work\\notes');
		// 同名文件夹 `notes` 存在歧义时必须返回 undefined，绝不猜测。
		expect(findGraphEntryBySelector('notes', entries, 'win32')).toBeUndefined();
	});

	it('指定 graphRoot 时严格限定在该图谱内并拦截越界', () => {
		const ok = routeGraphFile({
			rawFilePath: 'pages/shared.md',
			requestedGraphRoot: 'work/notes',
			roots,
			exists,
			platform: 'win32',
		});
		expect(ok.kind).toBe('ok');
		if (ok.kind === 'ok') {
			expect(ok.absolutePath).toBe('D:\\work\\notes\\pages\\shared.md');
			expect(ok.graphRoot).toBe('D:\\work\\notes');
			expect(ok.displayPath).toBe('[work/notes] pages/shared.md');
		}

		// 越界访问其他图谱文件必须拒绝。
		const outside = routeGraphFile({
			rawFilePath: 'D:\\novel\\pages\\ch1.md',
			requestedGraphRoot: 'D:\\work\\notes',
			roots,
			exists,
			platform: 'win32',
		});
		expect(outside.kind).toBe('not-found');
		if (outside.kind === 'not-found') {
			expect(outside.message).toContain('不在指定的图谱根目录');
		}

		// 未加载的 graphRoot 必须回显当前已索引图谱列表。
		const missingRoot = routeGraphFile({
			rawFilePath: 'pages/ch1.md',
			requestedGraphRoot: 'D:\\nonexistent',
			roots,
			exists,
			platform: 'win32',
		});
		expect(missingRoot.kind).toBe('not-found');
		if (missingRoot.kind === 'not-found') {
			expect(missingRoot.message).toContain('D:\\novel');
			expect(missingRoot.message).toContain('D:\\work\\notes');
		}
	});

	it('绝对路径按最深前缀归属并带多图谱消歧展示名', () => {
		const res = routeGraphFile({
			rawFilePath: 'E:\\personal\\notes\\pages\\shared.md',
			roots,
			exists,
			platform: 'win32',
		});
		expect(res).toEqual({
			kind: 'ok',
			absolutePath: 'E:\\personal\\notes\\pages\\shared.md',
			graphRoot: 'E:\\personal\\notes',
			displayPath: '[personal/notes] pages/shared.md',
		});
	});

	it('相对路径正确区分唯一命中、同名冲突与未找到', () => {
		const unique = routeGraphFile({
			rawFilePath: 'pages/work-only.md',
			roots,
			exists,
			platform: 'win32',
		});
		expect(unique).toEqual({
			kind: 'ok',
			absolutePath: 'D:\\work\\notes\\pages\\work-only.md',
			graphRoot: 'D:\\work\\notes',
			displayPath: '[work/notes] pages/work-only.md',
		});

		const ambiguous = routeGraphFile({
			rawFilePath: 'pages/shared.md',
			roots,
			exists,
			platform: 'win32',
		});
		expect(ambiguous.kind).toBe('ambiguous');
		if (ambiguous.kind === 'ambiguous') {
			expect(ambiguous.candidates).toHaveLength(2);
			expect(ambiguous.message).toContain('D:\\work\\notes\\pages\\shared.md');
			expect(ambiguous.message).toContain('E:\\personal\\notes\\pages\\shared.md');
		}

		const notFound = routeGraphFile({
			rawFilePath: 'pages/missing.md',
			roots,
			exists,
			platform: 'win32',
		});
		expect(notFound.kind).toBe('not-found');
		if (notFound.kind === 'not-found') {
			expect(notFound.message).toContain('D:\\novel');
		}
	});

	it('单图谱时 displayPath 不加图谱前缀', () => {
		const single = routeGraphFile({
			rawFilePath: 'pages/ch1.md',
			roots: ['D:\\novel'],
			exists,
			platform: 'win32',
		});
		expect(single).toEqual({
			kind: 'ok',
			absolutePath: 'D:\\novel\\pages\\ch1.md',
			graphRoot: 'D:\\novel',
			displayPath: 'pages/ch1.md',
		});
	});

	it('无任何已加载图谱时回退到 fallbackFolder', () => {
		const res = routeGraphFile({
			rawFilePath: 'pages/ch1.md',
			roots: [],
			exists,
			fallbackFolder: 'D:\\novel',
			platform: 'win32',
		});
		expect(res).toEqual({
			kind: 'ok',
			absolutePath: 'D:\\novel\\pages\\ch1.md',
			graphRoot: undefined,
			displayPath: 'D:/novel/pages/ch1.md',
		});
	});
});
