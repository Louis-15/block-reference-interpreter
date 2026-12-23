/**
 * 工作区多图谱编排器（VS Code 扩展侧）。
 *
 * 职责：
 * 1. 维护工作区内全部 Tine / Logseq 图谱的 `IndexService` 实例（并行建索引、增量增删）；
 * 2. 只注册 **1 份** 全局工作区、配置与文档监听器，按文件所属图谱精准分发给对应 `IndexService`；
 * 3. `syncGraphs()` 串行化防竞态，避免快速改配置或增删工作区文件夹时重复创建实例；
 * 4. 多图谱全量初始化或重建后统一弹 **1 次** 汇总通知，并在输出通道列出分图谱明细；
 * 5. 向编辑器 UI、命令与 8 个 AI 工具提供按文件/按根精确隔离的路由接口。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import * as vscode from 'vscode';

import {
	findGraphEntryBySelector,
	routeGraphFile,
} from '../core/graphFileRouter';
import type { GraphIndex } from '../core/graphIndex';
import { detectGraphRoot, nodePathProbe } from '../core/graphLocator';
import { t } from '../core/i18n';
import {
	buildGraphDisplayNameMap,
	findOwningGraphRoot,
	formatMultiGraphDisplayPath,
	normalizeGraphKey,
} from '../core/multiGraph';
import type { IndexStats } from '../core/types';
import { readConfig } from './config';
import { resolveGraphRoots } from './graphRootResolver';
import { IndexService } from './indexService';

/** 单个已注册图谱的对外句柄。 */
export interface GraphHandle {
	/** 图谱根目录绝对路径（保留原始大小写）。 */
	root: string;
	/** 图谱展示名称（单名或多图谱同名消歧后的名称）。 */
	name: string;
	/** 该图谱独立的内存索引。 */
	index: GraphIndex;
	/** 该图谱独立的索引服务。 */
	service: IndexService;
}

/** 统一文件路径路由结果。 */
export type ResolveFileResult =
	| {
			kind: 'ok';
			absolutePath: string;
			graphRoot: string | undefined;
			handle: GraphHandle | undefined;
			displayPath: string;
	  }
	| {
			kind: 'ambiguous';
			message: string;
			candidates: Array<{ graphRoot: string; absolutePath: string }>;
	  }
	| {
			kind: 'not-found';
			message: string;
	  };

interface RegisteredEntry {
	handle: GraphHandle;
	changeSub: vscode.Disposable;
}

/** 默认存在性检查：已打开文档视为存在，否则查磁盘。 */
function defaultFileExists(absolutePath: string): boolean {
	const key = normalizeGraphKey(absolutePath);
	const isOpen = vscode.workspace.textDocuments.some(
		(doc) => doc.uri.scheme === 'file' && normalizeGraphKey(doc.uri.fsPath) === key,
	);
	if (isOpen) {
		return true;
	}
	try {
		return fs.existsSync(absolutePath);
	} catch {
		return false;
	}
}

export class GraphRegistry implements vscode.Disposable {
	/** 归一化 key → 已注册图谱条目。 */
	private readonly entries = new Map<string, RegisteredEntry>();
	private readonly disposables: vscode.Disposable[] = [];
	private readonly changeEmitter = new vscode.EventEmitter<void>();

	private listenersAttached = false;
	/** 串行化队列：保证多次 `syncGraphs` / `rebuildAll` 不会并发重入。 */
	private readyPromise: Promise<void> = Promise.resolve();
	private initialized = false;
	private disposed = false;

	/** 任意图谱索引发生变化时触发，驱动行内渲染与反链徽章刷新。 */
	readonly onDidChange = this.changeEmitter.event;

	constructor(private readonly log: (message: string) => void) {}

	/** 后台初始化：挂载全局唯一监听器，并并发构建工作区全部图谱索引。 */
	initialize(): void {
		this.initialized = true;
		this.attachGlobalListeners();
		void this.enqueueSync(true);
	}

	/** 等待当前初始化或图谱同步/重建队列完成。 */
	async ensureReady(): Promise<void> {
		if (!this.initialized) {
			this.initialize();
		}
		await this.readyPromise;
	}

	/** 按最深前缀匹配找出文件所属的已注册图谱。 */
	getForFile(filePath: string): GraphHandle | undefined {
		if (this.entries.size === 0) {
			return undefined;
		}
		const roots = [...this.entries.values()].map((entry) => entry.handle.root);
		const matchedRoot = findOwningGraphRoot(filePath, roots);
		return matchedRoot ? this.entries.get(normalizeGraphKey(matchedRoot))?.handle : undefined;
	}

	/** 按图谱根目录或唯一展示名/目录名查找已注册图谱。 */
	getByRoot(graphRoot: string): GraphHandle | undefined {
		return findGraphEntryBySelector(graphRoot, this.getAll());
	}

	/** 返回全部已注册图谱（按路径字典序稳定排列）。 */
	getAll(): GraphHandle[] {
		return [...this.entries.values()]
			.map((entry) => entry.handle)
			.sort((a, b) => a.root.localeCompare(b.root));
	}

	/** 获取当前活动图谱：优先 `preferredFilePath` → 当前活动编辑器 → 第一个已注册图谱。 */
	getActive(preferredFilePath?: string): GraphHandle | undefined {
		if (preferredFilePath) {
			const matched = this.getForFile(preferredFilePath);
			if (matched) {
				return matched;
			}
		}
		const activeUri = vscode.window.activeTextEditor?.document.uri;
		if (activeUri && activeUri.scheme === 'file') {
			const matched = this.getForFile(activeUri.fsPath);
			if (matched) {
				return matched;
			}
		}
		return this.getAll()[0];
	}

	isMultiGraph(): boolean {
		return this.entries.size > 1;
	}

	isIndexedFile(filePath: string): boolean {
		const handle = this.getForFile(filePath);
		return handle ? handle.service.isIndexedFile(filePath) : false;
	}

	/** 格式化展示路径（单图谱不变；多图谱带前缀，同名文件夹自动附带父目录消歧）。 */
	formatDisplayPath(absolutePath: string, graphRoot?: string): string {
		const targetRoot = graphRoot ?? this.getForFile(absolutePath)?.root;
		if (!targetRoot) {
			return absolutePath.replace(/\\/g, '/');
		}
		const allRoots = this.getAll().map((handle) => handle.root);
		return formatMultiGraphDisplayPath(absolutePath, targetRoot, allRoots.length > 1, allRoots);
	}

	/** 查找某个 UUID 是否存在于当前图谱之外的其他已加载图谱（跨库只提示不渲染）。 */
	findUuidInOtherGraphs(uuid: string, excludeRoot?: string): GraphHandle[] {
		const normalized = uuid.toLowerCase();
		const excludeKey = excludeRoot ? normalizeGraphKey(excludeRoot) : undefined;
		return this.getAll().filter((handle) => {
			if (excludeKey && normalizeGraphKey(handle.root) === excludeKey) {
				return false;
			}
			return handle.index.lookupBlocks(normalized).length > 0;
		});
	}

	/** 统一路由工具传入的 `filePath`（与可选 `graphRoot`），纯决策逻辑在 `core/graphFileRouter.ts`。 */
	resolveFile(
		rawFilePath: string,
		requestedGraphRoot?: string,
		exists: (absolutePath: string) => boolean = defaultFileExists,
	): ResolveFileResult {
		const routed = routeGraphFile({
			rawFilePath,
			requestedGraphRoot,
			roots: this.getAll().map((handle) => handle.root),
			exists,
			fallbackFolder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
		});
		if (routed.kind !== 'ok') {
			return routed;
		}
		return {
			kind: 'ok',
			absolutePath: routed.absolutePath,
			graphRoot: routed.graphRoot,
			handle: routed.graphRoot
				? this.entries.get(normalizeGraphKey(routed.graphRoot))?.handle
				: undefined,
			displayPath: routed.displayPath,
		};
	}

	/** 并发重建全部已注册图谱，完成后统一弹 1 次汇总通知。 */
	async rebuildAll(options: { notify?: boolean } = {}): Promise<void> {
		const task = this.readyPromise
			.catch(() => {})
			.then(async () => {
				if (this.disposed) {
					return;
				}
				if (this.entries.size === 0) {
					await this.syncGraphs(options.notify !== false);
					return;
				}

				const startedAt = performance.now();
				const handles = this.getAll();
				const statsList = await Promise.all(
					handles.map((handle) => handle.service.rebuild({ notify: false })),
				);
				const elapsedMs = performance.now() - startedAt;

				this.logPerGraphBreakdown(handles, statsList, elapsedMs);
				if (options.notify !== false) {
					this.notifySummary(handles, statsList, elapsedMs);
				}
			});

		this.readyPromise = task;
		await task;
	}

	/** 手动选择图谱目录：有工作区时优先写 Workspace，避免污染其他多根工作区。 */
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
		const target =
			vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0
				? vscode.ConfigurationTarget.Workspace
				: vscode.ConfigurationTarget.Global;
		await vscode.workspace
			.getConfiguration('tineBlockRef')
			.update('graphRoot', folder.fsPath, target);
		await this.enqueueSync(true);
	}

	/** 串行化同步队列，杜绝并发重入竞态。 */
	private enqueueSync(notify: boolean): Promise<void> {
		const task = this.readyPromise
			.catch(() => {})
			.then(() => this.syncGraphs(notify))
			.catch((error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				this.log(t('[Error] Failed to initialise the index: {0}', message));
			});
		this.readyPromise = task;
		return task;
	}

	private refreshHandleNames(): void {
		const roots = [...this.entries.values()].map((entry) => entry.handle.root);
		const nameMap = buildGraphDisplayNameMap(roots);
		for (const [key, entry] of this.entries.entries()) {
			entry.handle.name = nameMap.get(key) ?? path.basename(entry.handle.root);
		}
	}

	/** 增量同步图谱集合：保留已有、释放移除、并发初始化新增。 */
	private async syncGraphs(notify: boolean): Promise<void> {
		if (this.disposed) {
			return;
		}
		const desired = new Map<string, string>();
		for (const root of resolveGraphRoots(this.log)) {
			desired.set(normalizeGraphKey(root), root);
		}

		let removedAny = false;
		for (const [key, entry] of [...this.entries.entries()]) {
			if (!desired.has(key)) {
				entry.changeSub.dispose();
				entry.handle.service.dispose();
				this.entries.delete(key);
				removedAny = true;
			}
		}

		const newlyAdded: GraphHandle[] = [];
		for (const [key, root] of desired.entries()) {
			if (this.entries.has(key)) {
				continue;
			}
			const service = new IndexService(root, this.log);
			const handle: GraphHandle = {
				root,
				name: path.basename(root),
				index: service.getIndex(),
				service,
			};
			const changeSub = service.onDidChange(() => this.changeEmitter.fire());
			this.entries.set(key, { handle, changeSub });
			newlyAdded.push(handle);
		}

		this.refreshHandleNames();

		if (this.entries.size === 0) {
			this.log(
				t(
					'[Info] No Tine graph root found.\n' +
						'        Open a note vault folder that contains both pages/ and logseq/ and it will be detected automatically;\n' +
						'        you can also specify it manually with the "Select Tine Graph Directory" command.',
				),
			);
			if (removedAny) {
				this.changeEmitter.fire();
			}
			return;
		}
		if (newlyAdded.length === 0) {
			if (removedAny) {
				this.changeEmitter.fire();
			}
			return;
		}

		const startedAt = performance.now();
		const statsList = await Promise.all(
			newlyAdded.map((handle) => handle.service.initialize()),
		);
		const elapsedMs = performance.now() - startedAt;

		if (newlyAdded.length > 1) {
			this.logPerGraphBreakdown(newlyAdded, statsList, elapsedMs);
		}
		if (removedAny) {
			this.changeEmitter.fire();
		}
		if (notify) {
			this.notifySummary(newlyAdded, statsList, elapsedMs);
		}
	}

	private logPerGraphBreakdown(
		handles: readonly GraphHandle[],
		statsList: readonly IndexStats[],
		wallElapsedMs: number,
	): void {
		if (handles.length <= 1) {
			return;
		}
		const details = handles
			.map((handle, i) => {
				const stats = statsList[i];
				return `${handle.name}: ${stats?.fileCount ?? 0} files / ${Math.round(stats?.elapsedMs ?? 0)}ms`;
			})
			.join(' | ');
		this.log(
			t(
				'[Index] Multi-graph summary ({0} graphs, wall {1}ms): {2}',
				handles.length,
				Math.round(wallElapsedMs),
				details,
			),
		);
	}

	private notifySummary(
		handles: readonly GraphHandle[],
		statsList: readonly IndexStats[],
		wallElapsedMs: number,
	): void {
		if (!readConfig().showIndexNotification || handles.length === 0) {
			return;
		}
		const totalFiles = statsList.reduce((sum, s) => sum + s.fileCount, 0);
		const totalIds = statsList.reduce((sum, s) => sum + s.idBlockCount, 0);
		const totalRefs = statsList.reduce((sum, s) => sum + s.referenceCount, 0);

		if (totalFiles === 0 && handles.length === 1) {
			void vscode.window.showWarningMessage(
				t(
					'Block Reference Interpreter: no notes found in the graph directory ({0}). Please check the graph directory setting.',
					handles[0]!.root,
				),
			);
			return;
		}

		const seconds = (wallElapsedMs / 1000).toFixed(1);
		if (handles.length === 1) {
			void vscode.window.showInformationMessage(
				t(
					'Block reference index built: {0} files / {1} blocks with ID / {2} references ({3}s)',
					totalFiles,
					totalIds,
					totalRefs,
					seconds,
				),
			);
			return;
		}
		void vscode.window.showInformationMessage(
			t(
				'Block reference index built across {0} graphs: {1} files / {2} blocks with ID / {3} references ({4}s)',
				handles.length,
				totalFiles,
				totalIds,
				totalRefs,
				seconds,
			),
		);
	}

	/** 只挂载 1 份全局工作区、配置与文档监听器。 */
	private attachGlobalListeners(): void {
		if (this.listenersAttached) {
			return;
		}
		this.listenersAttached = true;

		this.disposables.push(
			vscode.workspace.onDidChangeWorkspaceFolders(() => {
				void this.enqueueSync(true);
			}),
			vscode.workspace.onDidChangeConfiguration((event) => {
				const rootsChanged =
					event.affectsConfiguration('tineBlockRef.graphRoot') ||
					event.affectsConfiguration('tineBlockRef.graphRoots');
				const scopeChanged =
					event.affectsConfiguration('tineBlockRef.include') ||
					event.affectsConfiguration('tineBlockRef.exclude');
				if (rootsChanged) {
					void this.enqueueSync(true);
				} else if (scopeChanged) {
					void this.rebuildAll({ notify: true });
				}
			}),
			vscode.workspace.onDidChangeTextDocument((event) => {
				if (event.contentChanges.length === 0) {
					return;
				}
				this.getForFile(event.document.uri.fsPath)?.service.handleDocumentChanged(event.document);
			}),
			vscode.workspace.onDidCloseTextDocument((document) => {
				if (document.uri.scheme !== 'file') {
					return;
				}
				this.getForFile(document.uri.fsPath)?.service.handleDocumentClosed(document);
			}),
			// 空窗口启动后再打开单文件场景：当前无已注册图谱时自动纳管。
			vscode.window.onDidChangeActiveTextEditor((editor) => {
				if (this.entries.size > 0 || !editor || editor.document.uri.scheme !== 'file') {
					return;
				}
				if (detectGraphRoot(editor.document.uri.fsPath, nodePathProbe)) {
					void this.enqueueSync(true);
				}
			}),
		);
	}

	dispose(): void {
		this.disposed = true;
		for (const entry of this.entries.values()) {
			entry.changeSub.dispose();
			entry.handle.service.dispose();
		}
		this.entries.clear();
		this.changeEmitter.dispose();
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
		this.disposables.length = 0;
	}
}
