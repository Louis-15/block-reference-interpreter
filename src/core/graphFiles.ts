/**
 * 图谱 Markdown 文件枚举。
 *
 * 为什么不用 `vscode.workspace.findFiles`：
 * 它会唤醒 VS Code 的文件搜索服务（Ripgrep），冷启动实测 0.5–0.9 秒，
 * 是整个全量索引里最贵的一步，比读取与解析加起来还慢。
 * 而图谱的文件范围其实是**静态可枚举**的：include 默认是
 * `pages` + `**` + `*.md` / `journals` + `**` + `*.md` 这种带固定目录前缀的模式，
 * 直接递归这几个目录得到的文件集合与 findFiles 完全一致。
 *
 * 「收哪些文件」的判定仍复用 `matchSimpleGlob`，所以 include / exclude 的
 * 语义没有任何变化——被换掉的只是「怎么找」。
 *
 * 这一层不依赖 vscode：目录读取由调用方注入，便于单测，
 * 也便于将来换成别的宿主。
 */

import * as path from 'node:path';

import { matchSimpleGlob } from './globMatch';

/** 目录项的最小描述。只要这几项，避免把整个 `fs.Dirent` 搬进来。 */
export interface DirectoryEntry {
	/** 文件名或子目录名（不含路径）。 */
	name: string;
	/** 是否目录。 */
	isDirectory: boolean;
	/** 是否普通文件。软链接等既非目录也非文件的项会被忽略。 */
	isFile: boolean;
}

/** 读取一个目录的条目；失败时抛出，由实现方决定是否降级。 */
export type ReadDirectory = (absoluteDirectory: string) => Promise<DirectoryEntry[]>;

export interface ListGraphFilesOptions {
	/** 图谱根绝对路径。 */
	root: string;
	/** include 模式，相对图谱根，`/` 或 `\` 分隔。 */
	include: readonly string[];
	/** exclude 模式，相对图谱根。 */
	exclude: readonly string[];
	/**
	 * 递归深度上限。
	 *
	 * 只作防御：用户可能把 include 写成 `**\/*.md`，或图谱里出现意料之外的
	 * 深层嵌套与软链环。12 层足够覆盖任何真实笔记库。
	 */
	maxDepth?: number;
}

/** 一个待索引文件。 */
export interface GraphFileEntry {
	/** 绝对路径，带当前平台的分隔符。 */
	absolutePath: string;
	/** 相对图谱根的路径，统一 `/` 分隔，便于 glob 匹配与日志展示。 */
	relativePath: string;
}

const DEFAULT_MAX_DEPTH = 12;

/**
 * 从 include 模式里取出「静态目录前缀」。
 *
 * - `pages` + `**` + `*.md` → `pages`
 * - `pages/a.md`              → `pages`
 * - `**` + `*.md`             → `null`（没有静态前缀，只能从根开始遍历）
 *
 * 返回 `null` 表示该模式无法用于缩小遍历范围。
 */
function staticDirectoryPrefix(pattern: string): string | null {
	const normalized = pattern.replace(/\\/g, '/');
	const wildcardIndex = normalized.search(/[*?]/);

	// 完全没有通配符 = 直接命中某个文件，起始目录是它的父目录。
	if (wildcardIndex === -1) {
		const directory = path.posix.dirname(normalized);
		return directory === '.' ? '' : directory;
	}

	const trimmed = normalized.slice(0, wildcardIndex).replace(/\/+$/, '');
	return trimmed === '' ? null : trimmed;
}

/** 判断相对路径是否命中 include 且不命中 exclude。 */
function isIncluded(
	relativePath: string,
	include: readonly string[],
	exclude: readonly string[],
): boolean {
	if (!include.some((pattern) => matchSimpleGlob(relativePath, pattern))) {
		return false;
	}
	return !exclude.some((pattern) => matchSimpleGlob(relativePath, pattern));
}

/**
 * 深度优先遍历一个起始目录，把命中的 `.md` 文件交给 onFile。
 *
 * 目录读不了（权限不足、被占用、遍历期间被删除）时**跳过并继续**，
 * 与单文件读取失败的既有策略保持一致：一个坏目录不能让整次索引失败。
 */
async function walk(
	root: string,
	relativeDirectory: string,
	depth: number,
	maxDepth: number,
	readDirectory: ReadDirectory,
	onFile: (entry: GraphFileEntry) => void,
): Promise<void> {
	if (depth > maxDepth) {
		return;
	}

	const absoluteDirectory = relativeDirectory === '' ? root : path.join(root, relativeDirectory);

	let entries: DirectoryEntry[];
	try {
		entries = await readDirectory(absoluteDirectory);
	} catch {
		return;
	}

	for (const entry of entries) {
		const relativePath = relativeDirectory === '' ? entry.name : `${relativeDirectory}/${entry.name}`;

		if (entry.isDirectory) {
			await walk(root, relativePath, depth + 1, maxDepth, readDirectory, onFile);
			continue;
		}

		// 只收 Markdown。判定放在这里而不是交给 include 模式：
		// 用户可能把 include 写成 `pages/**`，那不是「收所有文件」的意思。
		if (!entry.isFile || !entry.name.toLowerCase().endsWith('.md')) {
			continue;
		}

		onFile({ absolutePath: path.join(root, relativePath), relativePath });
	}
}

/**
 * 列出参与索引的 Markdown 文件。
 *
 * 返回结果按 `relativePath` 字典序排序：索引的提交顺序会影响重复 ID 的
 * 候选顺序，两次重建必须给出完全一致的顺序，否则用户会看到候选列表抖动。
 */
export async function listGraphMarkdownFiles(
	options: ListGraphFilesOptions,
	readDirectory: ReadDirectory,
): Promise<GraphFileEntry[]> {
	const { root, include, exclude } = options;
	const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;

	/**
	 * 起始目录集合。
	 *
	 * 只要有任一 include 模式无法静态定位（例如 `**\/*.md`），就必须从图谱根
	 * 开始遍历，否则会漏掉文件。这是「正确性优先于性能」的唯一一处取舍。
	 */
	const startDirectories = new Set<string>();
	let mustScanRoot = false;

	for (const pattern of include) {
		const prefix = staticDirectoryPrefix(pattern);
		if (prefix === null) {
			mustScanRoot = true;
			break;
		}
		startDirectories.add(prefix);
	}

	const roots = mustScanRoot ? [''] : [...startDirectories];
	const found = new Map<string, GraphFileEntry>();

	const collect = (entry: GraphFileEntry): void => {
		if (!isIncluded(entry.relativePath, include, exclude)) {
			return;
		}
		found.set(entry.relativePath, entry);
	};

	for (const relativeRoot of roots) {
		await walk(root, relativeRoot, 0, maxDepth, readDirectory, collect);
	}

	return [...found.values()].sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}
