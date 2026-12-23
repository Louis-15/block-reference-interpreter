/**
 * `core/multiGraph.ts` 纯逻辑单元测试。
 *
 * 覆盖：
 * - Windows 盘符/大小写/末尾分隔符归一化
 * - 最深前缀匹配与相似前缀防误伤（`d:\vault2` 不得误匹配 `d:\vault`）
 * - 跨盘符判定
 * - 相对路径解析：唯一命中、同名冲突、未找到、防 `..` 路径穿越
 * - 单/多图谱展示路径与同名图谱文件夹自动父目录消歧
 */

import { describe, expect, it } from 'vitest';

import {
	buildGraphDisplayNameMap,
	findOwningGraphRoot,
	formatMultiGraphDisplayPath,
	isPathWithinRoot,
	normalizeGraphKey,
	resolveRelativeFileAcrossGraphs,
} from '../core/multiGraph';

describe('core/multiGraph', () => {
	it('Windows 下盘符、大小写与末尾分隔符归一化为同一 key', () => {
		expect(normalizeGraphKey('D:\\笔记同步\\知识库\\', 'win32')).toBe(
			normalizeGraphKey('d:\\笔记同步\\知识库', 'win32'),
		);
		expect(normalizeGraphKey('D:/Vault/Sub///', 'win32')).toBe(
			normalizeGraphKey('d:\\vault\\sub', 'win32'),
		);
		// 盘符根目录保留末尾反斜杠。
		expect(normalizeGraphKey('D:\\', 'win32')).toBe('d:\\');
	});

	it('POSIX 下保留大小写差异', () => {
		expect(normalizeGraphKey('/Graphs/Notes/', 'linux')).toBe('/Graphs/Notes');
		expect(normalizeGraphKey('/Graphs/Notes', 'linux')).not.toBe(
			normalizeGraphKey('/graphs/notes', 'linux'),
		);
	});

	it('isPathWithinRoot 严禁用 startsWith 误伤相似前缀和跨盘符路径', () => {
		expect(isPathWithinRoot('d:\\vault2\\pages\\a.md', 'd:\\vault', 'win32')).toBe(false);
		expect(isPathWithinRoot('d:\\vault\\pages\\a.md', 'd:\\vault', 'win32')).toBe(true);
		expect(isPathWithinRoot('d:\\vault', 'd:\\vault', 'win32')).toBe(true);
		expect(isPathWithinRoot('e:\\vault\\pages\\a.md', 'd:\\vault', 'win32')).toBe(false);
		expect(isPathWithinRoot('/graphs/novel2/pages/a.md', '/graphs/novel', 'linux')).toBe(false);
	});

	it('findOwningGraphRoot 按最深前缀精确匹配所属图谱', () => {
		const outer = 'D:\\vaults';
		const inner = 'D:\\vaults\\novel';
		const sibling = 'D:\\vaults2';
		const other = 'd:\\扁舟听雨工作室\\网文创作理论';

		expect(
			findOwningGraphRoot('d:\\vaults\\novel\\pages\\ch1.md', [outer, inner, sibling, other], 'win32'),
		).toBe(inner);
		expect(
			findOwningGraphRoot('d:\\vaults\\pages\\root.md', [outer, inner, sibling, other], 'win32'),
		).toBe(outer);
		expect(
			findOwningGraphRoot('d:\\vaults2\\pages\\a.md', [outer, inner, sibling, other], 'win32'),
		).toBe(sibling);
		expect(
			findOwningGraphRoot('D:\\扁舟听雨工作室\\网文创作理论\\pages\\傲娇.md', [outer, inner, sibling, other], 'win32'),
		).toBe(other);
		expect(
			findOwningGraphRoot('C:\\unrelated\\a.md', [outer, inner, sibling, other], 'win32'),
		).toBeUndefined();
	});

	it('resolveRelativeFileAcrossGraphs 区分唯一命中、同名冲突、未找到并拦截路径穿越', () => {
		const roots = ['/graphs/theory', '/graphs/novel'];
		const existing = new Set([
			'/graphs/theory/pages/only-theory.md',
			'/graphs/theory/pages/shared.md',
			'/graphs/novel/pages/shared.md',
			'/graphs/novel/pages/secret.md',
		]);

		expect(
			resolveRelativeFileAcrossGraphs(
				'pages/only-theory.md',
				roots,
				(p) => existing.has(p),
				'linux',
			),
		).toEqual({
			kind: 'unique',
			graphRoot: '/graphs/theory',
			absolutePath: '/graphs/theory/pages/only-theory.md',
		});

		const ambiguous = resolveRelativeFileAcrossGraphs(
			'pages/shared.md',
			roots,
			(p) => existing.has(p),
			'linux',
		);
		expect(ambiguous.kind).toBe('ambiguous');
		if (ambiguous.kind === 'ambiguous') {
			expect(ambiguous.candidates).toEqual([
				{ graphRoot: '/graphs/theory', absolutePath: '/graphs/theory/pages/shared.md' },
				{ graphRoot: '/graphs/novel', absolutePath: '/graphs/novel/pages/shared.md' },
			]);
		}

		expect(
			resolveRelativeFileAcrossGraphs('pages/none.md', roots, (p) => existing.has(p), 'linux'),
		).toEqual({ kind: 'not-found' });

		// 防路径穿越：从 theory 越界访问 novel 的文件或外部文件必须被拦截。
		expect(
			resolveRelativeFileAcrossGraphs(
				'../novel/pages/secret.md',
				roots,
				(p) => existing.has(p),
				'linux',
			),
		).toEqual({ kind: 'not-found' });
		expect(
			resolveRelativeFileAcrossGraphs(
				'../../etc/passwd',
				roots,
				(p) => existing.has(p),
				'linux',
			),
		).toEqual({ kind: 'not-found' });
		// 合法子路径内含 `..` 但未逃逸出根目录时仍允许正常解析。
		expect(
			resolveRelativeFileAcrossGraphs(
				'pages/sub/../only-theory.md',
				roots,
				(p) => existing.has(p),
				'linux',
			),
		).toEqual({
			kind: 'unique',
			graphRoot: '/graphs/theory',
			absolutePath: '/graphs/theory/pages/only-theory.md',
		});
	});

	it('buildGraphDisplayNameMap 在同名文件夹时自动附带父目录消歧', () => {
		const roots = ['D:\\work\\notes', 'E:\\personal\\notes', 'D:\\novel'];
		const map = buildGraphDisplayNameMap(roots, 'win32');

		expect(map.get(normalizeGraphKey('D:\\work\\notes', 'win32'))).toBe('work/notes');
		expect(map.get(normalizeGraphKey('E:\\personal\\notes', 'win32'))).toBe('personal/notes');
		expect(map.get(normalizeGraphKey('D:\\novel', 'win32'))).toBe('novel');
	});

	it('buildGraphDisplayNameMap 在不同盘符且路径全相同时附带盘符消歧', () => {
		const roots = ['D:\\notes', 'E:\\notes'];
		const map = buildGraphDisplayNameMap(roots, 'win32');

		expect(map.get(normalizeGraphKey('D:\\notes', 'win32'))).toBe('D:/notes');
		expect(map.get(normalizeGraphKey('E:\\notes', 'win32'))).toBe('E:/notes');
	});

	it('formatMultiGraphDisplayPath 单图谱保持原样，多图谱带前缀并支持同名消歧', () => {
		expect(
			formatMultiGraphDisplayPath(
				'd:\\笔记同步\\知识库\\pages\\a.md',
				'd:\\笔记同步\\知识库',
				false,
				undefined,
				'win32',
			),
		).toBe('pages/a.md');

		expect(
			formatMultiGraphDisplayPath(
				'd:\\笔记同步\\知识库\\pages\\a.md',
				'd:\\笔记同步\\知识库',
				true,
				undefined,
				'win32',
			),
		).toBe('[知识库] pages/a.md');

		const roots = ['d:\\work\\notes', 'e:\\personal\\notes'];
		expect(
			formatMultiGraphDisplayPath(
				'd:\\work\\notes\\pages\\outline.md',
				'd:\\work\\notes',
				true,
				roots,
				'win32',
			),
		).toBe('[work/notes] pages/outline.md');
		expect(
			formatMultiGraphDisplayPath(
				'e:\\personal\\notes\\pages\\outline.md',
				'e:\\personal\\notes',
				true,
				roots,
				'win32',
			),
		).toBe('[personal/notes] pages/outline.md');
	});
});
