/**
 * 单图谱索引服务：专注管理**单个明确 `graphRoot`** 的全量/增量索引、
 * `FileSystemWatcher`、`DocumentDebouncer` 与 `PendingChangeQueue`。
 *
 * 多图谱发现、工作区/配置监听、全局唯一文档监听分发与汇总通知已上移至
 * `GraphRegistry`（`src/vscode/graphRegistry.ts`），使本文件回落到 400 行以内。
 */

import * as path from 'node:path';

import * as vscode from 'vscode';

import { matchSimpleGlob } from '../core/globMatch';
import { listGraphMarkdownFiles, type GraphFileEntry } from '../core/graphFiles';
import { GraphIndex } from '../core/graphIndex';
import { t } from '../core/i18n';
import { normalizeGraphKey } from '../core/multiGraph';
import { PendingChangeQueue, type PendingChange } from '../core/pendingChanges';
import type { IndexStats } from '../core/types';
import { readConfig } from './config';
import { DocumentDebouncer } from './documentDebouncer';
import { replayPendingChanges } from './indexReplay';
import { readDirectoryEntries, readFileText } from './workspaceFs';

// 兼容既有调用方：这些符号曾定义在本文件，多处 UI/命令/工具模块直接从这里导入。
export { INDEX_DEBOUNCE_MS, readConfig } from './config';
export { readDirectoryEntries, readFileText } from './workspaceFs';

export class IndexService {
	private readonly index = new GraphIndex();
	private readonly disposables: vscode.Disposable[] = [];
	private readonly debouncer: DocumentDebouncer;
	/**
	 * 全量重建期间发生的文件变更先排队，结束后统一重放。
	 *
	 * 避免 `rebuild` 的 `clear()` → 并发读取 → 按序提交窗口期内，
	 * watcher 或防抖写入造成同一文件在 `byId` 里被登记两次。
	 */
	private readonly pendingDuringRebuild = new PendingChangeQueue();
	private readonly changeEmitter = new vscode.EventEmitter<void>();

	private watcher: vscode.FileSystemWatcher | undefined;
	private indexing = false;
	private disposed = false;

	/** 索引内容变化事件（由 GraphRegistry 汇总转发给行内渲染、反链徽章等）。 */
	readonly onDidChange = this.changeEmitter.event;

	constructor(
		private readonly graphRoot: string,
		private readonly log: (message: string) => void,
	) {
		this.debouncer = new DocumentDebouncer({
			isRebuilding: () => this.indexing,
			queueUpdate: (filePath, content) =>
				this.queueChangeDuringRebuild(filePath, { kind: 'update', content }),
			updateFile: (filePath, content) => this.index.updateFile(filePath, content),
			updateFromDisk: (filePath) => this.reloadFromDiskIntoIndex(filePath),
			removeFile: (filePath) => this.index.removeFile(filePath),
			isIndexedFile: (filePath) => this.isIndexedFile(filePath),
			onChanged: () => this.changeEmitter.fire(),
			log: this.log,
		});
	}

	/** 初始化单图谱：全量建索引并挂载本图谱的文件监听器。 */
	async initialize(): Promise<IndexStats> {
		this.log(t('[Index] Graph root: {0}', this.graphRoot));
		const stats = await this.rebuild({ notify: false });
		if (!this.disposed) {
			this.attachWatcher();
		}
		return stats;
	}

	getIndex(): GraphIndex {
		return this.index;
	}

	getGraphRoot(): string {
		return this.graphRoot;
	}

	/** 由 GraphRegistry 的全局唯一文档监听器精准分发：处理未保存文档改动。 */
	handleDocumentChanged(document: vscode.TextDocument): void {
		if (this.disposed || !this.debouncer.shouldTrack(document)) {
			return;
		}
		this.debouncer.schedule(document);
	}

	/** 由 GraphRegistry 的全局唯一文档监听器精准分发：文档关闭时回滚到磁盘版本。 */
	handleDocumentClosed(document: vscode.TextDocument): void {
		if (this.disposed || document.uri.scheme !== 'file') {
			return;
		}
		void this.debouncer.revertToDisk(document);
	}

	/**
	 * 全量重建本图谱索引。
	 *
	 * @param options.notify 单图谱直接调用时可弹窗；由 GraphRegistry 批量调用时传 false，
	 *   待全部图谱完成后统一弹 1 次汇总通知，避免连弹多个弹窗。
	 */
	async rebuild(options: { notify?: boolean } = {}): Promise<IndexStats> {
		if (this.indexing) {
			return this.index.getStats();
		}

		this.indexing = true;
		try {
			const listStartedAt = performance.now();
			const files = await this.listMarkdownFiles(this.graphRoot);
			// 枚举耗时计入总耗时：`elapsedMs` 必须代表用户真实等待时间（枚举 + 读取 + 解析）。
			const listMs = performance.now() - listStartedAt;
			const filePaths = files.map((file) => file.absolutePath);

			if (filePaths.length === 0) {
				this.log(
					t(
						'[Warning] No Markdown files matched under the graph root: {0}\n' +
							'          Make sure that directory contains pages/ or journals/, or change tineBlockRef.graphRoot in the settings.',
						this.graphRoot,
					),
				);
			}

			const stats = await this.index.rebuild(
				filePaths,
				(filePath) => readFileText(filePath),
				{ listMs },
			);
			this.log(
				t(
					'[Index] Done: {0} files / {1} blocks / {2} with ID / {3} references / {4} duplicate IDs / list {5}ms / read {6}ms / parse {7}ms / total {8}ms',
					stats.fileCount,
					stats.blockCount,
					stats.idBlockCount,
					stats.referenceCount,
					stats.duplicateIdCount,
					Math.round(stats.listMs),
					Math.round(stats.readMs),
					Math.round(stats.parseMs),
					Math.round(stats.elapsedMs),
				),
			);
			this.changeEmitter.fire();

			if (options.notify) {
				this.notifySingleGraphReady(stats, filePaths.length);
			}

			return stats;
		} finally {
			this.indexing = false;
			this.replayPendingChanges();
		}
	}

	/** 重建期间发生的变更排队，重建结束后按序重放。 */
	queueChangeDuringRebuild(filePath: string, change: PendingChange): void {
		this.pendingDuringRebuild.set(filePath, change);
	}

	/** 判断文件是否位于本图谱的 include 范围内且不在 exclude 范围内。 */
	isIndexedFile(filePath: string): boolean {
		const relative = path.relative(this.graphRoot, filePath).replace(/\\/g, '/');
		if (relative.startsWith('..') || path.isAbsolute(relative)) {
			return false;
		}
		const config = readConfig();
		const inInclude = config.include.some((pattern) => matchSimpleGlob(relative, pattern));
		if (!inInclude) {
			return false;
		}
		return !config.exclude.some((pattern) => matchSimpleGlob(relative, pattern));
	}

	private replayPendingChanges(): void {
		if (this.disposed) {
			this.pendingDuringRebuild.clear();
			return;
		}
		replayPendingChanges({
			index: this.index,
			queue: this.pendingDuringRebuild,
			reloadFromDisk: (filePath) => this.reloadFromDiskIntoIndex(filePath),
			onChanged: () => this.changeEmitter.fire(),
			log: this.log,
			formatError: (filePath, message) =>
				t('[Error] Failed to replay an index change for {0}: {1}', filePath, message),
		});
	}

	private async reloadFromDiskIntoIndex(filePath: string): Promise<void> {
		try {
			const content = await readFileText(filePath);
			this.index.updateFile(filePath, content);
		} catch {
			this.index.removeFile(filePath);
		}
		this.changeEmitter.fire();
	}

	private notifySingleGraphReady(stats: IndexStats, fileCount: number): void {
		if (!readConfig().showIndexNotification) {
			return;
		}
		if (fileCount === 0) {
			void vscode.window.showWarningMessage(
				t(
					'Block Reference Interpreter: no notes found in the graph directory ({0}). Please check the graph directory setting.',
					this.graphRoot,
				),
			);
			return;
		}
		const seconds = (stats.elapsedMs / 1000).toFixed(1);
		void vscode.window.showInformationMessage(
			t(
				'Block reference index built: {0} files / {1} blocks with ID / {2} references ({3}s)',
				stats.fileCount,
				stats.idBlockCount,
				stats.referenceCount,
				seconds,
			),
		);
	}

	private async listMarkdownFiles(root: string): Promise<GraphFileEntry[]> {
		const config = readConfig();
		return listGraphMarkdownFiles(
			{ root, include: config.include, exclude: config.exclude },
			(directory) => readDirectoryEntries(directory),
		);
	}

	/** 挂载本图谱专属的文件系统监听器，做增量更新。 */
	private attachWatcher(): void {
		this.disposeWatcher();
		const pattern = new vscode.RelativePattern(vscode.Uri.file(this.graphRoot), '**/*.md');
		const watcher = vscode.workspace.createFileSystemWatcher(pattern);

		const update = async (uri: vscode.Uri): Promise<void> => {
			if (!this.isIndexedFile(uri.fsPath)) {
				return;
			}
			if (this.indexing) {
				this.queueChangeDuringRebuild(uri.fsPath, { kind: 'update' });
				return;
			}
			try {
				const content = await readFileText(uri.fsPath);
				this.index.updateFile(uri.fsPath, content);
				this.changeEmitter.fire();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.log(t('[Error] Incremental update failed for {0}: {1}', uri.fsPath, message));
			}
		};

		// 内存内容优先于磁盘：若该文件在编辑器有未保存修改，忽略过期的磁盘事件。
		const hasDirtyEditor = (filePath: string): boolean => {
			const targetKey = normalizeGraphKey(filePath);
			return vscode.workspace.textDocuments.some(
				(document) =>
					document.uri.scheme === 'file' &&
					normalizeGraphKey(document.uri.fsPath) === targetKey &&
					document.isDirty,
			);
		};

		watcher.onDidChange((uri) => {
			if (hasDirtyEditor(uri.fsPath)) {
				return;
			}
			void update(uri);
		});
		watcher.onDidCreate((uri) => void update(uri));
		watcher.onDidDelete((uri) => {
			if (!this.isIndexedFile(uri.fsPath)) {
				return;
			}
			if (this.indexing) {
				this.queueChangeDuringRebuild(uri.fsPath, { kind: 'delete' });
				return;
			}
			this.index.removeFile(uri.fsPath);
			this.changeEmitter.fire();
		});

		this.watcher = watcher;
		this.disposables.push(watcher);
	}

	private disposeWatcher(): void {
		this.watcher?.dispose();
		this.watcher = undefined;
	}

	dispose(): void {
		this.disposed = true;
		// 先清定时器，防止释放后再向索引写入数据。
		this.debouncer.dispose();
		this.pendingDuringRebuild.clear();
		this.disposeWatcher();
		this.changeEmitter.dispose();
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
		this.disposables.length = 0;
	}
}
