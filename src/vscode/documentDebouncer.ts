/**
 * 编辑器内容变化的防抖与回滚。
 *
 * 为什么需要这一层：FileSystemWatcher 只监听磁盘。用户在编辑器里新增一个
 * 带 `id::` 的块、或新增一个 `((uuid))` 引用，只要还没保存，磁盘没变、
 * watcher 不触发，索引里就没有这个块 —— 表现为「刚写的引用一悬停就显示未找到」。
 *
 * 加上这层后：改一个字（防抖 250ms）索引就跟上，不需要先保存。
 *
 * 独立成文件的原因：这里有四个互相牵制的状态（按文档的定时器、
 * 重建期排队、关闭时回滚、分屏判断），是索引服务里最容易出竞态的一段，
 * 单独放一处才好审。
 */

import * as vscode from 'vscode';

import { t } from '../core/i18n';
import { INDEX_DEBOUNCE_MS } from './config';

/** 文档防抖器需要的外部能力。 */
export interface DocumentWatcherDeps {
	/** 全量重建是否正在进行；重建期间不能直接改索引。 */
	isRebuilding(): boolean;
	/** 重建期间把变更排队，等重建结束后重放。 */
	queueUpdate(filePath: string, content: string): void;
	/** 直接把内存内容写进索引。 */
	updateFile(filePath: string, content: string): void;
	/** 用磁盘内容覆盖索引；文件已删除时移除。 */
	updateFromDisk(filePath: string): Promise<void>;
	/** 移除某个文件。 */
	removeFile(filePath: string): void;
	/** 是否参与索引（include/exclude 判定）。 */
	isIndexedFile(filePath: string): boolean;
	/** 索引变化后通知订阅者。 */
	onChanged(): void;
	/** 记日志。 */
	log(message: string): void;
}

/**
 * 防抖地把未保存的编辑写进索引。
 *
 * 按文档分桶是必要的：用户可能同时编辑两个笔记，
 * 共用一个定时器会让后一次编辑把前一次的更新取消掉。
 */
export class DocumentDebouncer {
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private disposed = false;

	constructor(private readonly deps: DocumentWatcherDeps) {}

	/** 判断某个文档是否应由内存内容驱动索引。 */
	shouldTrack(document: vscode.TextDocument): boolean {
		// 排除只读虚拟文档（展开全文用的 tine-blockref: 方案）与其他非文件协议。
		if (document.uri.scheme !== 'file') {
			return false;
		}
		if (!document.uri.fsPath.toLowerCase().endsWith('.md')) {
			return false;
		}
		return this.deps.isIndexedFile(document.uri.fsPath);
	}

	/** 防抖后把该文档的内存内容写进索引。 */
	schedule(document: vscode.TextDocument): void {
		const key = document.uri.toString();
		const existing = this.timers.get(key);
		if (existing) {
			clearTimeout(existing);
		}

		const timer = setTimeout(() => {
			this.timers.delete(key);
			if (this.disposed) {
				return;
			}
			try {
				const filePath = document.uri.fsPath;
				const text = document.getText();
				// 重建期间直接改索引会被随后的提交阶段二次登记，必须先排队。
				if (this.deps.isRebuilding()) {
					this.deps.queueUpdate(filePath, text);
					return;
				}
				this.deps.updateFile(filePath, text);
				this.deps.onChanged();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.deps.log(
					t('[Error] Failed to update the index for the unsaved document {0}: {1}', document.uri.fsPath, message),
				);
			}
		}, INDEX_DEBOUNCE_MS);

		this.timers.set(key, timer);
	}

	/**
	 * 文档关闭后用磁盘内容覆盖索引。
	 *
	 * 场景：用户在编辑器里加了一个块，然后关掉不保存（或撤销）。
	 * 若不回滚，索引里会残留一个磁盘上不存在的块，
	 * 表现为「这个块明明能搜到，但文件里没有」。
	 */
	async revertToDisk(closed: vscode.TextDocument): Promise<void> {
		if (this.disposed) {
			return;
		}

		const filePath = closed.uri.fsPath;

		// 关掉文档时必须取消挂起的防抖回调：
		// 否则它会在回滚之后才执行，用内存里的旧文本把磁盘版本重新覆盖回去。
		const pending = this.timers.get(closed.uri.toString());
		if (pending) {
			clearTimeout(pending);
			this.timers.delete(closed.uri.toString());
		}

		// 分屏时同一文件可能有另一个编辑器还开着，此时内存内容仍然有效，不能回滚。
		const stillOpen = vscode.workspace.textDocuments.some(
			(other) => other !== closed && other.uri.scheme === 'file' && other.uri.fsPath === filePath,
		);
		if (stillOpen) {
			return;
		}

		if (!this.deps.isIndexedFile(filePath)) {
			return;
		}

		try {
			await this.deps.updateFromDisk(filePath);
		} catch {
			// 文件已被删除：交给 watcher 的删除事件处理即可。
			this.deps.removeFile(filePath);
		}
		this.deps.onChanged();
	}

	/** 取走某文档的挂起定时器（切换图谱时清理用）。 */
	dispose(): void {
		this.disposed = true;
		for (const timer of this.timers.values()) {
			clearTimeout(timer);
		}
		this.timers.clear();
	}
}
