/**
 * 图谱文件枚举器。
 *
 * 这套枚举器取代了 `vscode.workspace.findFiles`（后者的文件搜索服务冷启动
 * 要 0.5–0.9 秒）。它必须与 findFiles + include/exclude **判定完全等价**，
 * 否则表现为「某些引用总是找不到」，而且很难联想到是枚举器的问题。
 */

import { describe, expect, it } from 'vitest';

import { listGraphMarkdownFiles, type DirectoryEntry } from '../core/graphFiles';

/** 用一棵「路径 → 条目」的树模拟文件系统。 */
type Tree = Record<string, DirectoryEntry[]>;

/** 统一分隔符：遍历器用 path.join 拼绝对路径，Windows 上会带反斜杠。 */
function normalize(directory: string): string {
	return directory.replace(/\\/g, '/');
}

function makeFs(tree: Tree) {
	const visited: string[] = [];
	const read = async (directory: string): Promise<DirectoryEntry[]> => {
		const key = normalize(directory);
		visited.push(key);
		const entries = tree[key];
		if (!entries) {
			throw new Error(`ENOENT: ${key}`);
		}
		return entries;
	};
	return { read, visited };
}

const dir = (name: string): DirectoryEntry => ({ name, isDirectory: true, isFile: false });
const file = (name: string): DirectoryEntry => ({ name, isDirectory: false, isFile: true });

const ROOT = '/graph';

const DEFAULT_INCLUDE = ['pages/**/*.md', 'journals/**/*.md'];
const DEFAULT_EXCLUDE = ['logseq/**', '.tine-trash/**', '**/bak/**', '**/.recycle/**'];

describe('listGraphMarkdownFiles 基本行为', () => {
	it('只收 pages/ 与 journals/ 下的 Markdown，不进入其它目录', async () => {
		const { read, visited } = makeFs({
			[ROOT]: [dir('pages'), dir('journals'), dir('logseq'), dir('assets')],
			[`${ROOT}/pages`]: [file('a.md'), file('image.png')],
			[`${ROOT}/journals`]: [file('2026-01-01.md')],
			[`${ROOT}/logseq`]: [file('bak.md')],
		});

		const entries = await listGraphMarkdownFiles({ root: ROOT, include: DEFAULT_INCLUDE, exclude: DEFAULT_EXCLUDE }, read);

		expect(entries.map((entry) => entry.relativePath)).toEqual(['journals/2026-01-01.md', 'pages/a.md']);
		// 关键：logseq/ 与其他目录根本不该被打开。
		expect(visited).not.toContain(`${ROOT}/logseq`);
		expect(visited).not.toContain(`${ROOT}/assets`);	});

	it('递归子目录，并给出平台无关的相对路径', async () => {
		const { read } = makeFs({
			[ROOT]: [dir('pages')],
			[`${ROOT}/pages`]: [dir('主题')],
			[`${ROOT}/pages/主题`]: [file('子页.md')],
		});

		const entries = await listGraphMarkdownFiles({ root: ROOT, include: DEFAULT_INCLUDE, exclude: [] }, read);

		expect(entries).toHaveLength(1);
		expect(entries[0]?.relativePath).toBe('pages/主题/子页.md');
		expect(normalize(entries[0]?.absolutePath ?? '')).toBe(`${ROOT}/pages/主题/子页.md`);
	});

	it('结果按相对路径排序，保证两次重建顺序一致', async () => {
		const { read } = makeFs({
			[ROOT]: [dir('pages'), dir('journals')],
			[`${ROOT}/pages`]: [file('z.md'), file('a.md'), file('m.md')],
			[`${ROOT}/journals`]: [file('2026-02.md')],
		});

		const entries = await listGraphMarkdownFiles({ root: ROOT, include: DEFAULT_INCLUDE, exclude: [] }, read);

		expect(entries.map((entry) => entry.relativePath)).toEqual([
			'journals/2026-02.md',
			'pages/a.md',
			'pages/m.md',
			'pages/z.md',
		]);
	});
});

describe('listGraphMarkdownFiles 的过滤语义', () => {
	it('exclude 模式生效（相对图谱根）', async () => {
		const { read } = makeFs({
			[ROOT]: [dir('pages')],
			[`${ROOT}/pages`]: [dir('bak'), file('keep.md')],
			[`${ROOT}/pages/bak`]: [file('old.md')],
		});

		const entries = await listGraphMarkdownFiles(
			{ root: ROOT, include: DEFAULT_INCLUDE, exclude: ['**/bak/**'] },
			read,
		);

		expect(entries.map((entry) => entry.relativePath)).toEqual(['pages/keep.md']);
	});

	it('没有静态前缀的模式从图谱根开始遍历，不会漏文件', async () => {
		const { read } = makeFs({
			[ROOT]: [dir('pages'), dir('other')],
			[`${ROOT}/pages`]: [file('a.md')],
			[`${ROOT}/other`]: [file('b.md')],
		});

		const entries = await listGraphMarkdownFiles({ root: ROOT, include: ['**/*.md'], exclude: [] }, read);

		expect(entries.map((entry) => entry.relativePath)).toEqual(['other/b.md', 'pages/a.md']);
	});

	it('多个 include 命中同一文件时只保留一份', async () => {
		const { read } = makeFs({
			[ROOT]: [dir('pages')],
			[`${ROOT}/pages`]: [file('a.md')],
		});

		const entries = await listGraphMarkdownFiles(
			{ root: ROOT, include: ['pages/**/*.md', 'pages/a.md', 'pages/**'], exclude: [] },
			read,
		);

		expect(entries.map((entry) => entry.relativePath)).toEqual(['pages/a.md']);
	});

	it('非 Markdown 文件与未知类型的条目都被跳过', async () => {
		const { read } = makeFs({
			[ROOT]: [dir('pages')],
			[`${ROOT}/pages`]: [file('a.md'), file('b.txt'), { name: 'link', isDirectory: false, isFile: false }],
		});

		const entries = await listGraphMarkdownFiles({ root: ROOT, include: ['pages/**'], exclude: [] }, read);

		expect(entries.map((entry) => entry.relativePath)).toEqual(['pages/a.md']);
	});
});

describe('listGraphMarkdownFiles 的容错', () => {
	it('目录读不了时跳过该目录，其余文件照常返回', async () => {
		const { read } = makeFs({
			[ROOT]: [dir('pages')],
			// pages 本身不在树里 → readDirectory 抛错
		});

		const entries = await listGraphMarkdownFiles({ root: ROOT, include: DEFAULT_INCLUDE, exclude: [] }, read);

		expect(entries).toEqual([]);
	});

	it('深度保护生效，不会因异常嵌套无限递归', async () => {
		const tree: Tree = { [ROOT]: [dir('pages')] };
		let current = `${ROOT}/pages`;
		for (let level = 0; level < 30; level++) {
			tree[current] = [dir('deep')];
			current = `${current}/deep`;
		}

		const { read, visited } = makeFs(tree);
		await listGraphMarkdownFiles(
			{ root: ROOT, include: DEFAULT_INCLUDE, exclude: [], maxDepth: 3 },
			read,
		);

		// 深度保护必须真的截断遍历：用「pages 下打开了多少个目录」证明，
		// 而不是只看结果为空（目录里本来就没有 md，空结果会是假阳性）。
		const pageDirectories = visited.filter((directory) => directory === `${ROOT}/pages` || directory.startsWith(`${ROOT}/pages/`));
		expect(pageDirectories).toHaveLength(4); // pages 本身 + 3 层
	});
});
