/**
 * 按行范围读取笔记片段。
 *
 * 为什么需要它：现有的「读块」只能按 UUID 查。但 AI 从目录里拿到的是
 * **行范围**（「12.2.1 在行 91–119」），它没有 UUID 可用——那段文字可能根本
 * 不是带 ID 的块，也可能包含多个块。
 *
 * 有了按行读，AI 才走得通「先看目录 → 再定点精读」这条路径：
 * 目录告诉它行范围，它直接读那几行，范围内的块引用照常展开。
 *
 * 关键是**按块边界对齐**：直接把行切片会切断块结构（续行会失去所属的块），
 * 所以要把范围扩展到覆盖完整的块，并在输出里保留块层级。
 *
 * 这一层不依赖 vscode。
 */

import type { ParsedFile } from './types';

/** 按行读的选项。 */
export interface SliceLinesOptions {
	/**
	 * 允许把范围向外扩展到完整的块边界。
	 *
	 * 默认 true。关掉后严格按给的行切，可能切出半截块——
	 * 只在调用方明确知道自己在做什么时才关。
	 */
	expandToBlockBoundary?: boolean;
}

/** 按行读的结果。 */
export interface SliceLinesResult {
	/** 实际返回的起始行（0-based，含）。可能因对齐而小于请求值。 */
	startLine: number;
	/** 实际返回的结束行（0-based，含）。可能因对齐而大于请求值。 */
	endLine: number;
	/** 是否因对齐而扩展过范围。 */
	expanded: boolean;
	/** 原始的行数组（已对齐）。 */
	lines: string[];
	/** 范围内命中的块引用。 */
	references: ParsedFile['references'];
	/** 范围内涉及的块下标（在 parsed.blocks 中的下标）。 */
	blockIndexes: number[];
}

/**
 * 把请求的行范围对齐到完整的块边界。
 *
 * 关键约束：**只在必要时向外扩，绝不因为父块重叠就吞下它的全部子孙。**
 *
 * 反例（真实笔记库踩到过）：请求「行 143–161」这一节，而它的祖先
 * `# 12 收到情感表达` 覆盖行 54–386。若按「有重叠就纳入整个块的 endLine」
 * 处理，结果会从 19 行膨胀成 333 行——AI 想要一节，却拿回一整章。
 *
 * 正确做法分两步：
 * 1. **向上扩**：找到「包含起始行的最深块」，把起点退到它的首行，
 *    保证不切出半截块（续行会失去所属块）；
 * 2. **向下扩**：只把**结束行所落块**的子块包含进来，不碰其它块。
 */
function alignToBlocks(
	parsed: ParsedFile,
	startLine: number,
	endLine: number,
): { startLine: number; endLine: number; blockIndexes: number[] } {
	// 第一步：向上扩到包含起始行的最深块的首行。
	let alignedStart = startLine;
	let ownerOfStart = -1;
	for (let index = 0; index < parsed.blocks.length; index++) {
		const block = parsed.blocks[index];
		if (!block) {
			continue;
		}
		if (startLine >= block.startLine && startLine <= block.endLine) {
			if (ownerOfStart === -1 || block.indent >= (parsed.blocks[ownerOfStart]?.indent ?? -1)) {
				ownerOfStart = index;
			}
		}
	}
	if (ownerOfStart >= 0) {
		const owner = parsed.blocks[ownerOfStart];
		if (owner && owner.startLine < alignedStart) {
			alignedStart = owner.startLine;
		}
	}

	// 第二步：向下扩到包含结束行的块所覆盖的最后一行（只影响它自己与它的子孙）。
	let alignedEnd = endLine;
	let ownerOfEnd = -1;
	for (let index = 0; index < parsed.blocks.length; index++) {
		const block = parsed.blocks[index];
		if (!block) {
			continue;
		}
		if (endLine >= block.startLine && endLine <= block.endLine) {
			if (ownerOfEnd === -1 || block.indent >= (parsed.blocks[ownerOfEnd]?.indent ?? -1)) {
				ownerOfEnd = index;
			}
		}
	}
	if (ownerOfEnd >= 0) {
		const owner = parsed.blocks[ownerOfEnd];
		if (owner && owner.endLine > alignedEnd) {
			alignedEnd = owner.endLine;
		}
	}

	// 收集与最终范围重叠的块下标（用于调用方统计/展示）。
	const blockIndexes: number[] = [];
	for (let index = 0; index < parsed.blocks.length; index++) {
		const block = parsed.blocks[index];
		if (!block) {
			continue;
		}
		if (block.endLine < alignedStart || block.startLine > alignedEnd) {
			continue;
		}
		blockIndexes.push(index);
	}

	return { startLine: alignedStart, endLine: alignedEnd, blockIndexes };
}

/**
 * 按行范围切出笔记片段。
 *
 * @param parsed 解析结果（用于对齐块边界与取出引用）
 * @param startLine 请求的起始行（0-based，含）
 * @param endLine 请求的结束行（0-based，含）
 */
export function sliceLines(
	parsed: ParsedFile,
	startLine: number,
	endLine: number,
	options: SliceLinesOptions = {},
): SliceLinesResult {
	const total = parsed.lines.length;

	// 夹到合法范围，并容忍模型把行列写反。
	let from = Math.max(0, Math.min(startLine, endLine));
	let to = Math.min(total - 1, Math.max(startLine, endLine));

	if (from > to || total === 0) {
		return { startLine: 0, endLine: -1, expanded: false, lines: [], references: [], blockIndexes: [] };
	}

	const expand = options.expandToBlockBoundary ?? true;
	let blockIndexes: number[] = [];
	const requestedFrom = from;
	const requestedTo = to;

	if (expand) {
		const aligned = alignToBlocks(parsed, from, to);
		from = Math.max(0, Math.min(aligned.startLine, total - 1));
		to = Math.min(total - 1, Math.max(aligned.endLine, from));
		blockIndexes = aligned.blockIndexes;
	} else {
		for (let index = 0; index < parsed.blocks.length; index++) {
			const block = parsed.blocks[index];
			if (!block) {
				continue;
			}
			if (block.endLine < from || block.startLine > to) {
				continue;
			}
			blockIndexes.push(index);
		}
	}

	const references = parsed.references.filter((hit) => hit.line >= from && hit.line <= to);

	return {
		startLine: from,
		endLine: to,
		expanded: from !== requestedFrom || to !== requestedTo,
		lines: parsed.lines.slice(from, to + 1),
		references,
		blockIndexes,
	};
}
