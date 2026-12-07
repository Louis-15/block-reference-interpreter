/**
 * 生成「笔记目录」：标题/首行 + 行范围 + 该节引用数。
 *
 * 为什么需要它：
 * AI 现在读一篇笔记只有「整篇展开」一条路，而整篇展开后平均膨胀 2.5 倍，
 * 2 万字符预算下常常只能展开 1/34 处引用——付了最贵的代价，拿最不完整的结果。
 *
 * 正确路径是「先看目录、再定点精读」：
 *   目录只占几百到几千字符，却能让 AI 一眼看出「哪一节值得读」。
 *
 * 「目录」包含两种信息，缺一不可：
 * 1. 标题或块首行 —— 让人/模型知道这一节讲什么；
 * 2. 行范围 + 本节引用数 —— 让模型能直接按行精读，且知道这节里有没有引用要展开。
 *
 * 对没有标题的笔记退化为「块首行清单」，保证 100% 覆盖。
 *
 * 这一层不依赖 vscode。
 */

import { headingLevelOf } from './blockSearch';
import { getBlockTitle, stripHeadingMarks } from './render';
import type { ParsedFile } from './types';

/** 目录项类型。 */
export type OutlineEntryKind = 'heading' | 'block';

/** 一条目录项。 */
export interface OutlineEntry {
	/** 标题块的层级（1–6）；非标题块为 0。 */
	level: number;
	/** 这一节的起始行（0-based，含）。 */
	startLine: number;
	/** 这一节的结束行（0-based，含）。含全部子块。 */
	endLine: number;
	/** 显示标题：标题块去掉 `#` 标记，普通块取首行正文。 */
	title: string;
	/** 这一节范围内（含子块）的块引用处数，按不同 UUID 去重。 */
	referenceCount: number;
	/** 这一节里出现的不同 UUID 数（重复引用同一块只算一次）。 */
	distinctReferenceCount: number;
	/** 这一节自身的子块数量（不含孙块）。 */
	childCount: number;
	/** 目录项类型。 */
	kind: OutlineEntryKind;
}

/** 目录生成选项。 */
export interface OutlineOptions {
	/**
	 * 最多返回多少条。
	 *
	 * 目录本身很便宜（一行几十字符），但要防住「223 个标题」这类极端情况
	 * 在特别长的大纲下仍然超标。默认 200。
	 */
	limit?: number;
	/**
	 * 没有标题的笔记，是否退化为「块首行清单」。
	 *
	 * 默认 true。关掉后这类笔记会返回空目录——只有在调用方
	 * 明确只想要标题时才该关。
	 */
	fallbackToBlocks?: boolean;
	/**
	 * 计算引用数时是否包含子块范围。
	 *
	 * 默认 true：一节标题下的所有内容都算「这一节」，这也符合阅读直觉。
	 */
	includeDescendants?: boolean;
	/**
	 * 只保留某一层级的标题（1 = `#`，2 = `##` …）；不传则不限。
	 */
	maxLevel?: number;
	/**
	 * 自适应折叠的阈值。
	 *
	 * 标题总数不超过它时**全部列出**；超过时只列到 `collapseLevel` 层，
	 * 并告知调用方「还有更深的层级，需要时再按层查询」。
	 *
	 * 为什么需要：真实库里有 223 个标题的笔记，全列出来要 8759 字符，
	 * 把「目录很便宜」这个前提直接毁掉。而大多数场景下，一二级标题
	 * 已经足够定位到该读哪一块。
	 */
	collapseThreshold?: number;
	/**
	 * 折叠时保留到第几级，默认 2（即 `#` 与 `##`）。
	 */
	collapseLevel?: number;
}

/**
 * 为每个块算出「它管辖的结束行」。
 *
 * 对标题块：覆盖它自己 + 全部后代 + 直到下一个同级或更高级标题之前的所有块。
 * 这是「章节」的自然语义，也是用户读笔记时的心智模型。
 */
function computeSectionRanges(parsed: ParsedFile): Map<number, number> {
	const ranges = new Map<number, number>();
	const blocks = parsed.blocks;

	/**
	 * 逆序扫描：每个标题管辖到「下一个 level <= 自己的块」之前。
	 *
	 * 逆序的好处是可以在一次线性扫描里用「已算好的后续标题」确定边界：
	 * 从后往前，遇到标题时只需要看后面的块，而不用回扫。
	 */
	/** 每个层级最近一次遇到的标题下标。 */
	const nextAtLevel = new Array<number>(7).fill(-1);

	for (let index = blocks.length - 1; index >= 0; index--) {
		const block = blocks[index];
		if (!block) {
			continue;
		}

		const title = getBlockTitle(block.ownLines[0] ?? '');
		const level = headingLevelOf(title);
		if (level === 0) {
			continue;
		}

		// 该标题的结束行：下一个 level <= 自己的标题的起始行 - 1；没有则到文件末。
		let endLine = parsed.lines.length - 1;
		for (let inner = 1; inner <= level; inner++) {
			const boundary = nextAtLevel[inner];
			if (boundary !== undefined && boundary >= 0) {
				const boundaryBlock = blocks[boundary];
				if (boundaryBlock && boundaryBlock.startLine - 1 < endLine) {
					endLine = boundaryBlock.startLine - 1;
				}
			}
		}

		/**
		 * 至少覆盖该标题块的整个子树。
		 *
		 * 不能只兜底到 `block.startLine`：Tine 笔记里 `###` 可能写在更深的缩进下
		 * （例如 `## 1.2` 的子块里塞了一个 `### 1.2.3`），此时标题语义上的边界
		 * （下一个同级标题之前）会短于它真实的块结构。真实库实测过：
		 * `信息差曝光.md` 的「1.2.3 人脉/社交认证」目录只给 36–37，
		 * 而它的子树延伸到 51，中间「2.3.1 大佬」「2.3.2 高价值异性」整段丢失。
		 */
		if (endLine < block.endLine) {
			endLine = block.endLine;
		}
		ranges.set(index, endLine);
		nextAtLevel[level] = index;
	}

	return ranges;
}

/**
 * 统计某一行范围内出现的块引用。
 *
 * 用二分定位起点：`parsed.references` 由扫描器逐行产出，行号天然递增。
 * 若从文件头线性扫，一篇 65 处引用的笔记每节都要扫一遍，是 O(N×M)。
 */
function countReferencesInRange(
	parsed: ParsedFile,
	startLine: number,
	endLine: number,
): { total: number; distinct: number } {
	const references = parsed.references;

	let low = 0;
	let high = references.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		const hit = references[mid];
		if (hit !== undefined && hit.line < startLine) {
			low = mid + 1;
		} else {
			high = mid;
		}
	}

	let total = 0;
	const distinct = new Set<string>();
	for (let index = low; index < references.length; index++) {
		const hit = references[index];
		if (!hit || hit.line > endLine) {
			break;
		}
		total++;
		distinct.add(hit.uuid);
	}
	return { total, distinct: distinct.size };
}

/**
 * 生成笔记目录。
 *
 * 返回按文件顺序排列的条目。有标题时只列标题；没有标题且
 * `fallbackToBlocks` 为 true 时退化为块首行清单。
 *
 * **自适应折叠**：标题总数超过 `collapseThreshold`（默认 40）时，
 * 只列到 `collapseLevel`（默认 2）层。真实库里有 223 个标题的笔记，
 * 全列要 8759 字符；而一二级标题通常已经够定位。
 * 需要更细时，调用方传 `maxLevel: 3` 再查一次即可。
 */
export function buildNoteOutline(parsed: ParsedFile, options: OutlineOptions = {}): OutlineEntry[] {
	const limit = Math.max(1, Math.min(options.limit ?? 200, 500));
	const includeDescendants = options.includeDescendants ?? true;
	const ranges = computeSectionRanges(parsed);

	/** 先收集全部标题，再决定要不要折叠——折叠与否取决于总数。 */
	const headings: Array<{ blockIndex: number; level: number }> = [];
	for (let index = 0; index < parsed.blocks.length; index++) {
		const block = parsed.blocks[index];
		if (!block) {
			continue;
		}
		const level = headingLevelOf(getBlockTitle(block.ownLines[0] ?? ''));
		if (level > 0) {
			headings.push({ blockIndex: index, level });
		}
	}

	const entries: OutlineEntry[] = [];

	const pushEntry = (blockIndex: number, level: number, kind: OutlineEntryKind): void => {
		const block = parsed.blocks[blockIndex];
		if (!block) {
			return;
		}

		const rawTitle = getBlockTitle(block.ownLines[0] ?? '');
		const title = level > 0 ? stripHeadingMarks(rawTitle) : rawTitle;

		// 结束行：标题用章节范围；普通块用它自己的子树范围。
		const endLine = includeDescendants
			? (ranges.get(blockIndex) ?? block.endLine)
			: block.endLine;

		const { total, distinct } = countReferencesInRange(parsed, block.startLine, endLine);

		entries.push({
			level,
			startLine: block.startLine,
			endLine,
			title: title.trim(),
			referenceCount: total,
			distinctReferenceCount: distinct,
			childCount: block.children.length,
			kind,
		});
	};

	// 一个标题都没有：退化为块首行清单，保证 AI 仍有可用的定位手段。
	if (headings.length === 0) {
		if (options.fallbackToBlocks ?? true) {
			for (let index = 0; index < parsed.blocks.length; index++) {
				pushEntry(index, 0, 'block');
			}
		}
		return entries.slice(0, limit);
	}

	/**
	 * 决定实际列到第几级。
	 *
	 * 显式给了 maxLevel 就照办（调用方明确知道要什么）；
	 * 否则按总数自适应：少就全列，多就只列到 collapseLevel。
	 */
	const collapseThreshold = options.collapseThreshold ?? 40;
	const collapseLevel = options.collapseLevel ?? 2;
	const autoCollapse = headings.length > collapseThreshold;
	const effectiveMaxLevel =
		options.maxLevel ?? (autoCollapse ? collapseLevel : Number.POSITIVE_INFINITY);

	for (const heading of headings) {
		if (heading.level <= effectiveMaxLevel) {
			pushEntry(heading.blockIndex, heading.level, 'heading');
		}
	}

	/**
	 * 折叠后一条不剩时，回落到「最浅的那一层」。
	 *
	 * 极端但真实的情况：一篇笔记有 41 个标题、**全部是 `###`**。
	 * 此时 `autoCollapse` 为真、`effectiveMaxLevel = 2`，所有 level 3 都被过滤，
	 * 目录变成空数组——而 `outlineWasCollapsed()` 仍返回 true，调用方会提示
	 * 「标题较多，只列到二级」。用户看到的是「有内容但被折叠」，实际什么都没有。
	 *
	 * 显式给了 `maxLevel` 时不回落：那是调用方明确要求的结果（哪怕是空）。
	 */
	if (entries.length === 0 && options.maxLevel === undefined && headings.length > 0) {
		const shallowest = Math.min(...headings.map((heading) => heading.level));
		for (const heading of headings) {
			if (heading.level === shallowest) {
				pushEntry(heading.blockIndex, heading.level, 'heading');
			}
		}
	}

	return entries.slice(0, limit);
}

/**
 * 判断目录是否因为条目过多而被折叠了某些层级。
 *
 * 调用方据此追加一句「还有更深的层级，可用 maxLevel 展开」，
 * 否则 AI 会误以为这篇笔记只有一二级标题。
 */
export function outlineWasCollapsed(parsed: ParsedFile, options: OutlineOptions = {}): boolean {
	if (options.maxLevel !== undefined) {
		return false;
	}
	const collapseThreshold = options.collapseThreshold ?? 40;
	const collapseLevel = options.collapseLevel ?? 2;

	let total = 0;
	let deeperThanCollapse = 0;
	for (const block of parsed.blocks) {
		const level = headingLevelOf(getBlockTitle(block.ownLines[0] ?? ''));
		if (level === 0) {
			continue;
		}
		total++;
		if (level > collapseLevel) {
			deeperThanCollapse++;
		}
	}
	return total > collapseThreshold && deeperThanCollapse > 0;
}

/**
 * 把目录渲染成给 AI 看的紧凑文本。
 *
 * 格式刻意做成「一行一条」：
 * ```
 *   91–119  ### 12.2.1 嘴硬否定型（最常见）  3 处引用
 * ```
 * 行范围在最前，模型可以**直接**拿它去调「按行读」，不需要再做换算。
 */
export function renderOutline(entries: readonly OutlineEntry[], options: { indent?: boolean } = {}): string {
	const indent = options.indent ?? true;
	const lines: string[] = [];

	for (const entry of entries) {
		const range = `${entry.startLine + 1}–${entry.endLine + 1}`;
		const prefix = indent && entry.level > 1 ? '  '.repeat(entry.level - 1) : '';
		const marks = entry.level > 0 ? '#'.repeat(entry.level) + ' ' : '';

		let meta = '';
		if (entry.distinctReferenceCount > 0) {
			meta =
				entry.referenceCount === entry.distinctReferenceCount
					? `  ${entry.referenceCount} 处引用`
					: `  ${entry.referenceCount} 处引用（${entry.distinctReferenceCount} 个不同块）`;
		}

		lines.push(`${range.padStart(11)}  ${prefix}${marks}${entry.title}${meta}`);
	}

	return lines.join('\n');
}
