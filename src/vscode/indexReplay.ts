/**
 * 索引重建期间的变更重放。
 *
 * 为什么需要它：`GraphIndex.rebuild` 会先 `clear()`、再并发读取（几百毫秒），
 * 最后按顺序提交。如果这期间文件监听或编辑器防抖直接调用 `updateFile`，
 * 数据会先写进索引、随后又被重建的提交阶段重复登记一次——同一个文件在
 * `byId` 里出现两次，表现为「重复 ID」误报，而且几乎不可能联想到是时序问题。
 *
 * 并发读取把这个窗口从几毫秒扩大到几百毫秒，所以必须显式排队。
 */

import type { GraphIndex } from '../core/graphIndex';
import type { PendingChange, PendingChangeQueue } from '../core/pendingChanges';

/** 重放所需的最小依赖。 */
export interface ReplayDeps {
	/** 目标索引。 */
	index: GraphIndex;
	/** 用户排队中的变更。 */
	queue: PendingChangeQueue;
	/** 从磁盘重读一个文件并写进索引；失败时按「已删除」处理。 */
	reloadFromDisk(filePath: string): Promise<void>;
	/** 重放结束后通知订阅者（行内渲染、反链标记需要刷新）。 */
	onChanged(): void;
	/** 记录单条变更重放失败，不让整批中断。 */
	log(message: string): void;
	/** 拼错误日志。 */
	formatError(filePath: string, message: string): string;
}

/**
 * 重放重建期间累积的变更。
 *
 * 顺序由 `PendingChangeQueue.drain()` 保证（删除在更新之前），
 * 这样「同名文件先删后建」能落到正确结果。
 */
export function replayPendingChanges(deps: ReplayDeps): void {
	const changes = deps.queue.drain();
	if (changes.length === 0) {
		return;
	}

	for (const [filePath, change] of changes) {
		try {
			applyOne(deps, filePath, change);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			deps.log(deps.formatError(filePath, message));
		}
	}

	deps.onChanged();
}

/** 应用单条变更。 */
function applyOne(deps: ReplayDeps, filePath: string, change: PendingChange): void {
	if (change.kind === 'delete') {
		deps.index.removeFile(filePath);
		return;
	}

	if (change.content !== undefined) {
		// 内存内容优先：它可能包含用户尚未保存的编辑。
		// 若改读磁盘，会把用户刚敲的内容丢掉。
		deps.index.updateFile(filePath, change.content);
		return;
	}

	void deps.reloadFromDisk(filePath);
}
