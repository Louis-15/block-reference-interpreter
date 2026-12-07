/**
 * 索引服务：把纯逻辑的 GraphIndex 接到 VS Code 的文件系统与工作区生命周期上。
 *
 * 职责：
 * 1. 找到 Tine 图谱根目录（配置优先，其次自动探测工作区）；
 * 2. 按 include/exclude 规则列出 Markdown 文件并建索引；
 * 3. 监听文件变更做增量更新；
 * 4. 对外提供「等待索引就绪」的 Promise，避免 hover/工具在索引还没建好时拿到空结果。
 */

import * as path from 'node:path';

import * as vscode from 'vscode';

import { GraphIndex } from '../core/graphIndex';
import { listGraphMarkdownFiles, type GraphFileEntry } from '../core/graphFiles';
import { matchSimpleGlob } from '../core/globMatch';
import { PendingChangeQueue, type PendingChange } from '../core/pendingChanges';
import { nodePathProbe } from '../core/graphLocator';
import type { IndexStats } from '../core/types';
import { t } from '../core/i18n';
import { readConfig } from './config';
import { DocumentDebouncer } from './documentDebouncer';
import { detectGraphRootFromWorkspace, isUnderAnyWorkspaceFolder, resolveGraphRoot } from './graphRootResolver';
import { replayPendingChanges } from './indexReplay';
import { readDirectoryEntries, readFileText } from './workspaceFs';

// 兼容既有调用方：这些符号曾定义在本文件，多处从这里导入。
export { INDEX_DEBOUNCE_MS, readConfig } from './config';
export { readDirectoryEntries, readFileText } from './workspaceFs';

export class IndexService {
	private readonly index = new GraphIndex();
	private readonly disposables: vscode.Disposable[] = [];

	private graphRoot: string | undefined;
	private watcher: vscode.FileSystemWatcher | undefined;
	private readyPromise: Promise<void> | undefined;
	private indexing = false;
	/** 工作区/配置监听是否已挂上（避免 initialize 被多次调用时重复挂）。 */
	private listenersAttached = false;
	/**
	 * 每个「未保存文档」的防抖定时器现在由 `DocumentDebouncer` 管理。
	 *
	 * 保留这个字段只是为了 dispose 时统一清理，避免重建/释放竞态。
	 */
	private readonly debouncer: DocumentDebouncer;
	/** 是否已释放，防止 dispose 之后定时器回调还在改索引。 */
	private disposed = false;
	/**
	 * 全量重建期间发生的文件变更，重建结束后统一重放。
	 *
	 * 为什么必须排队：`rebuild` 会先 `clear()`、再并发读取（几百毫秒），
	 * 最后按顺序提交。如果这期间 watcher 直接 `updateFile`，数据会先写进
	 * 索引、随后又被重建的提交阶段重复登记一次——同一文件在 `byId` 里出现
	 * 两次，表现为「重复 ID」误报，而且很难联想到是时序问题。
	 */
	private readonly pendingDuringRebuild = new PendingChangeQueue();

	/**
	 * 索引内容变化事件。
	 *
	 * 用来驱动「行内渲染」刷新：当 Tine 在外部改了某个被引用块，
	 * 引用方的文件本身没变，但显示的标题需要更新。
	 * 没有这个事件，用户会看到过期的旧标题。
	 */
	private readonly changeEmitter = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changeEmitter.event;

	constructor(private readonly log: (message: string) => void) {
		this.debouncer = new DocumentDebouncer({
			isRebuilding: () => this.indexing,
			queueUpdate: (filePath, content) => this.queueChangeDuringRebuild(filePath, { kind: 'update', content }),
			updateFile: (filePath, content) => this.index.updateFile(filePath, content),
			updateFromDisk: (filePath) => this.reloadFromDiskIntoIndex(filePath),
			removeFile: (filePath) => this.index.removeFile(filePath),
			isIndexedFile: (filePath) => this.isIndexedFile(filePath),
			onChanged: () => this.changeEmitter.fire(),
			log: this.log,
		});
	}

	/** 后台初始化：探测图谱根、全量建索引、挂监听器。失败只记日志不抛出。 */
	initialize(): void {
		/**
		 * 监听器必须在探测之前挂上。
		 *
		 * 否则「启动时没找到图谱 → 用户随后打开了一个笔记库文件夹」这条路径会失效：
		 * 没有监听器就没人通知我们去重新探测，用户只能手动执行重建索引命令。
		 */
		this.attachWorkspaceListeners();

		this.readyPromise = this.doInitialize().catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			this.log(t('[Error] Failed to initialise the index: {0}', message));
		});
	}

	private async doInitialize(): Promise<void> {
		const root = this.resolveGraphRoot();
		if (!root) {
			this.log(
				t(
					'[Info] No Tine graph root found.\n' +
						'        Open a note vault folder that contains both pages/ and logseq/ and it will be detected automatically;\n' +
						'        you can also specify it manually with the "Select Tine Graph Directory" command.',
				),
			);
			return;
		}

		this.graphRoot = root;
		this.log(t('[Index] Graph root: {0}', root));
		await this.rebuild();
		this.attachWatcher();
	}

	/**
	 * 解析图谱根：配置值优先，其次从工作区自动探测。
	 */
	private resolveGraphRoot(): string | undefined {
		return resolveGraphRoot(this.log);
	}

	/** 从当前工作区自动探测图谱根目录。 */
	private detectFromWorkspace(): string | undefined {
		return detectGraphRootFromWorkspace();
	}

	/**
	 * 挂「工作区文件夹变化」与「配置变化」的监听。
	 *
	 * 这两个监听解决了两个实际问题：
	 * 1. 启动时没有笔记库，之后用户才打开一个 → 需要重新探测；
	 * 2. 用户改了 `tineBlockRef.graphRoot` / include / exclude → 索引要跟着变。
	 *
	 * 没有它们，用户每次换笔记库都得手动执行「重建索引」。
	 */
	private attachWorkspaceListeners(): void {
		if (this.listenersAttached) {
			return;
		}
		this.listenersAttached = true;

		this.disposables.push(
			vscode.workspace.onDidChangeWorkspaceFolders(() => {
				void this.handleWorkspaceFoldersChanged();
			}),
			vscode.workspace.onDidChangeConfiguration((event) => {
				void this.handleConfigurationChanged(event);
			}),
		);

		this.attachDocumentListeners();
	}

	/**
	 * 监听编辑器里的内容变化（含**未保存**）。
	 *
	 * 具体的防抖与回滚逻辑在 `DocumentDebouncer`：这里只负责挂事件。
	 */
	private attachDocumentListeners(): void {
		this.disposables.push(
			vscode.workspace.onDidChangeTextDocument((event) => {
				// 纯选区变化、折叠等也会触发该事件，只有真正改了文本才处理。
				if (event.contentChanges.length === 0) {
					return;
				}
				if (!this.debouncer.shouldTrack(event.document)) {
					return;
				}
				this.debouncer.schedule(event.document);
			}),
			vscode.workspace.onDidCloseTextDocument((document) => {
				if (document.uri.scheme !== 'file') {
					return;
				}
				void this.debouncer.revertToDisk(document);
			}),
		);
	}

	/** 打开 / 关闭文件夹后的处理。 */
	private async handleWorkspaceFoldersChanged(): Promise<void> {
		// 用户显式配置了图谱目录时以配置为准，不因为换了工作区就擅自切换。
		const configured = readConfig().graphRoot;
		if (configured) {
			if (configured !== this.graphRoot && nodePathProbe.isDirectory(configured)) {
				await this.switchTo(configured, t('workspace changed, switching to the configured graph directory'));
			}
			return;
		}

		const detected = this.detectFromWorkspace();

		if (!detected) {
			/**
			 * 新工作区里没有图谱。
			 *
			 * 分两种情况，不能一律清空：
			 * - 旧的图谱目录已不属于当前任何工作区 → 确实该清空，否则会残留上一份笔记的数据；
			 * - 旧的图谱仍在某个工作区里（只是没被探测到） → 保留，避免误清。
			 */
			if (this.graphRoot && !this.isUnderAnyWorkspaceFolder(this.graphRoot)) {
				this.log(t('[Index] The current workspace has no Tine graph; the index was cleared.'));
				this.index.clear();
				this.graphRoot = undefined;
				this.disposeWatcher();
				this.changeEmitter.fire();
			}
			return;
		}

		if (detected === this.graphRoot) {
			// 图谱没变，无需重建。
			return;
		}

		await this.switchTo(detected, t('detected a new Tine graph directory'));
	}

	/** 配置变化后的处理。 */
	private async handleConfigurationChanged(event: vscode.ConfigurationChangeEvent): Promise<void> {
		const rootChanged = event.affectsConfiguration('tineBlockRef.graphRoot');
		const scopeChanged =
			event.affectsConfiguration('tineBlockRef.include') ||
			event.affectsConfiguration('tineBlockRef.exclude');

		if (!rootChanged && !scopeChanged) {
			return;
		}

		if (rootChanged) {
			const configured = readConfig().graphRoot;

			if (configured && configured !== this.graphRoot) {
				await this.switchTo(configured, t('graph directory setting changed'));
				return;
			}

			if (!configured) {
				// 配置被清空 → 回到自动探测。
				const detected = this.detectFromWorkspace();
				if (detected) {
					await this.switchTo(detected, t('graph directory setting cleared, falling back to auto-detection'));
					return;
				}
				if (this.graphRoot) {
					this.log(t('[Index] Graph directory setting cleared and no new graph detected; the index is unchanged.'));
				}
				return;
			}
		}

		if (scopeChanged) {
			await this.rebuild();
		}
	}

	/** 判断某路径是否位于当前任一个工作区文件夹之内。 */
	private isUnderAnyWorkspaceFolder(target: string): boolean {
		return isUnderAnyWorkspaceFolder(target);
	}

	/**
	 * 切换到指定图谱根并重建索引。
	 *
	 * `readyPromise` 一并替换：否则并发调用 `ensureReady()` 的悬停/工具
	 * 会等到「旧索引建完」就返回，拿到的是上一个笔记库的数据。
	 */
	private async switchTo(root: string, reason: string): Promise<void> {
		this.log(t('[Index] {0}: {1}', reason, root));
		this.graphRoot = root;
		this.disposeWatcher();

		this.readyPromise = (async () => {
			await this.rebuild();
			this.attachWatcher();
		})().catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			this.log(t('[Error] Failed to switch the graph directory: {0}', message));
		});

		await this.readyPromise;
	}

	/** 等待首次索引完成（供工具/hover 调用）。 */
	async ensureReady(): Promise<void> {
		if (!this.readyPromise) {
			this.initialize();
		}
		await this.readyPromise;
	}

	getIndex(): GraphIndex {
		return this.index;
	}

	getGraphRoot(): string | undefined {
		return this.graphRoot;
	}

	/** 让用户手动选择图谱目录（写入用户设置）。 */
	async selectGraphRoot(): Promise<void> {
		const picked = await vscode.window.showOpenDialog({
			canSelectFolders: true,
			canSelectFiles: false,
			canSelectMany: false,
			openLabel: t('Set as Tine graph root'),
			title: t('Select the Tine graph folder that contains pages/ and logseq/'),
		});

		const folder = picked?.[0];
		if (!folder) {
			return;
		}

		/**
		 * 先切换并重建，再写设置。
		 *
		 * 顺序有意义：写设置会触发 `onDidChangeConfiguration`，
		 * 而那个监听器看到 `configured !== graphRoot` 会再切一次。
		 * 先切换让两者相等，监听器就自然跳过，不会重复建索引。
		 */
		await this.switchTo(folder.fsPath, t('graph directory selected manually'));

		await vscode.workspace
			.getConfiguration('tineBlockRef')
			.update('graphRoot', folder.fsPath, vscode.ConfigurationTarget.Global);
	}

	/**
	 * 全量重建索引。
	 *
	 * @param options.notify 是否在完成后弹出右下角提示；默认 true。
	 *   文件监听触发的增量更新不走这里，所以不会每次编辑都弹窗。
	 */
	async rebuild(options: { notify?: boolean } = {}): Promise<IndexStats> {
		if (this.indexing) {
			// 并发重建没有意义，直接返回当前统计，避免重复扫全库。
			return this.index.getStats();
		}
		if (!this.graphRoot) {
			this.resolveAndSetRoot();
		}
		if (!this.graphRoot) {
			return this.index.getStats();
		}

		this.indexing = true;
		try {
			const listStartedAt = Date.now();
			const files = await this.listMarkdownFiles(this.graphRoot);
			// 枚举耗时单独统计并回填给 GraphIndex：`elapsedMs` 必须代表
			// 用户实际等待的时间（枚举 + 读取 + 解析），否则通知里的秒数会偏小。
			const listMs = Date.now() - listStartedAt;
			const filePaths = files.map((file) => file.absolutePath);

			// 一个文件都没找到，几乎一定是路径配错了，而不是"笔记库恰好为空"。
			// 不提示的话，用户只会看到工具报「未找到块」，完全不知道是索引没建起来。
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

			if (options.notify !== false) {
				this.notifyIndexReady(stats, filePaths.length);
			}

			return stats;
		} finally {
			this.indexing = false;
			this.replayPendingChanges();
		}
	}

	/**
	 * 重建期间发生的变更先记下来，重建完成后按顺序重放。
	 */
	queueChangeDuringRebuild(path: string, change: PendingChange): void {
		this.pendingDuringRebuild.set(path, change);
	}

	/** 重放重建期间累积的变更。 */
	private replayPendingChanges(): void {
		// 释放后不再写索引：否则 dispose 的清理会被随后的重放覆盖。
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

	/** 从磁盘重读单个文件并更新索引（重建期间排队的变更用）。 */
	private async reloadFromDiskIntoIndex(filePath: string): Promise<void> {
		try {
			const content = await readFileText(filePath);
			this.index.updateFile(filePath, content);
		} catch {
			this.index.removeFile(filePath);
		}
		this.changeEmitter.fire();
	}

	/**
	 * 右下角提示索引已完成。
	 *
	 * 用 `showInformationMessage` 而不是只写日志：用户装完插件后没有任何反馈，
	 * 会怀疑「到底有没有生效」。一条能看见的提示是最直接的确认。
	 *
	 * 注意：只有全量重建才提示。文件保存触发的增量更新不提示，
	 * 否则每改一个字就弹一次，会非常烦。
	 */
	private notifyIndexReady(stats: IndexStats, fileCount: number): void {
		if (!readConfig().showIndexNotification) {
			return;
		}

		if (fileCount === 0) {
			void vscode.window.showWarningMessage(
				t(
					'Block Reference Interpreter: no notes found in the graph directory ({0}). Please check the graph directory setting.',
					this.graphRoot ?? t('(not detected)'),
				),
			);
			return;
		}

		// elapsedMs 现在包含枚举耗时，通知里的秒数就是用户真实等待的时间。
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

	private resolveAndSetRoot(): void {
		const root = this.resolveGraphRoot();
		if (root) {
			this.graphRoot = root;
		}
	}

	/**
	 * 列出参与索引的 Markdown 文件。
	 *
	 * 走 `listGraphMarkdownFiles` 直接递归 pages/ 与 journals/，
	 * 不再调用 `workspace.findFiles`：后者要唤醒文件搜索服务，
	 * 实测冷启动 0.5–0.9 秒，比读取和解析加起来还贵。
	 *
	 * 兼容性：远程工作区（SSH / WSL / Codespaces）同样走这里的 `workspace.fs`，
	 * 只是逐个目录读取；目录数远小于文件数，开销可以接受。
	 */
	private async listMarkdownFiles(root: string): Promise<GraphFileEntry[]> {
		const config = readConfig();
		return listGraphMarkdownFiles(
			{ root, include: config.include, exclude: config.exclude },
			(directory) => readDirectoryEntries(directory),
		);
	}

	/** 挂文件监听，做增量更新。 */
	private attachWatcher(): void {
		if (!this.graphRoot) {
			return;
		}

		this.disposeWatcher();
		const pattern = new vscode.RelativePattern(vscode.Uri.file(this.graphRoot), '**/*.md');
		const watcher = vscode.workspace.createFileSystemWatcher(pattern);

		const update = async (uri: vscode.Uri): Promise<void> => {
			if (!this.isIndexedFile(uri.fsPath)) {
				return;
			}
			// 重建期间排队：读取期间改索引会被随后的提交阶段二次登记。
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

		/**
		 * 磁盘变化时，若该文件在编辑器里有未保存修改，**不能**用磁盘内容覆盖索引。
		 *
		 * 竞态场景：用户保存后立刻继续打字（未保存），此时 watcher 才收到
		 * 「保存」那次变更。若照单全收，索引会被回退到保存时的旧版本，
		 * 用户刚敲的内容要等下一次防抖才恢复，中间这段时间查询结果会不对。
		 */
		const hasDirtyEditor = (filePath: string): boolean =>
			vscode.workspace.textDocuments.some(
				(document) =>
					document.uri.scheme === 'file' && document.uri.fsPath === filePath && document.isDirty,
			);

		watcher.onDidChange((uri) => {
			if (hasDirtyEditor(uri.fsPath)) {
				// 内存内容更新，磁盘版本已过期，忽略这次磁盘事件。
				return;
			}
			void update(uri);
		});
		watcher.onDidCreate((uri) => void update(uri));
		watcher.onDidDelete((uri) => {
			if (this.isIndexedFile(uri.fsPath)) {
				if (this.indexing) {
					this.queueChangeDuringRebuild(uri.fsPath, { kind: 'delete' });
					return;
				}
				this.index.removeFile(uri.fsPath);
				this.changeEmitter.fire();
			}
		});

		this.watcher = watcher;
		this.disposables.push(watcher);
	}

	/**
	 * 判断文件是否位于 include 范围内、且不在 exclude 范围内。
	 *
	 * 公开这个方法是必要的：反链 CodeLens 需要知道「当前文档是否参与索引」，
	 * 否则在 `logseq/` 里的备份文件上也会显示反链，而那些文件根本不进索引。
	 */
	isIndexedFile(filePath: string): boolean {
		if (!this.graphRoot) {
			return false;
		}
		// 必须相对于「图谱根」而不是「工作区根」计算：
		// 用户可能把 VS Code 打开在图谱的父目录，两者不是一回事。
		const relative = path.relative(this.graphRoot, filePath).replace(/\\/g, '/');
		if (relative.startsWith('..')) {
			return false;
		}
		const config = readConfig();
		const inInclude = config.include.some((pattern) => matchSimpleGlob(relative, pattern));
		if (!inInclude) {
			return false;
		}
		return !config.exclude.some((pattern) => matchSimpleGlob(relative, pattern));
	}

	private disposeWatcher(): void {
		this.watcher?.dispose();
		this.watcher = undefined;
	}

	dispose(): void {
		this.disposed = true;

		// 先清定时器：否则清理完索引之后，挂起的回调还会往里写数据。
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
