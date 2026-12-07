/**
 * 全量重建期间的索引变更队列。
 *
 * 为什么需要它：`GraphIndex.rebuild` 会先 `clear()`、再并发读取（几百毫秒），
 * 最后按顺序提交。如果这期间文件监听或编辑器防抖直接调用 `updateFile`，
 * 数据会先写进索引、随后又被重建的提交阶段重复登记一次——同一个文件在
 * `byId` 里出现两次，表现为「重复 ID」误报，而且几乎不可能联想到是时序问题。
 *
 * 并发读取把这个窗口从几毫秒扩大到几百毫秒，所以必须显式排队。
 *
 * 这一层不依赖 vscode，便于单测。
 */

/** 一条待重放的变更。 */
export interface PendingChange {
	/**
	 * - `update`：文件内容变了，用 `content` 或磁盘内容重新索引
	 * - `delete`：文件不存在了
	 */
	kind: 'update' | 'delete';
	/**
	 * 编辑器里的**内存**内容。
	 *
	 * 有值时优先用它而不是重读磁盘：防抖回调持有用户尚未保存的编辑，
	 * 重放时若改读磁盘，会把用户刚敲的内容丢掉。
	 */
	content?: string;
}

/** 按文件路径累积变更，同一路径后者覆盖前者。 */
export class PendingChangeQueue {
	private readonly changes = new Map<string, PendingChange>();

	/** 记录一次变更。同一路径只保留最后一次，中间态没有意义。 */
	set(filePath: string, change: PendingChange): void {
		this.changes.set(filePath, change);
	}

	get size(): number {
		return this.changes.size;
	}

	/**
	 * 取走全部变更并清空。
	 *
	 * 删除排在更新之前：「同名文件先删后建」这类操作必须让重建后的内容生效，
	 * 否则会残留一个指向已删除文件的空记录。
	 */
	drain(): Array<[string, PendingChange]> {
		if (this.changes.size === 0) {
			return [];
		}
		const drained = [...this.changes.entries()];
		this.changes.clear();
		return drained.sort(([leftPath, left], [rightPath, right]) => {
			if (left.kind !== right.kind) {
				return left.kind === 'delete' ? -1 : 1;
			}
			return leftPath.localeCompare(rightPath);
		});
	}

	/** 丢弃全部排队变更（释放时用）。 */
	clear(): void {
		this.changes.clear();
	}
}
