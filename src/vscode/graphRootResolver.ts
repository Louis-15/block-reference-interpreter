/**
 * 图谱根目录探测（VS Code 侧）。
 *
 * 纯探测算法在 `core/graphLocator`；这里只负责决定「当前工作区有哪些图谱」：
 * 1. 收集显式配置（`tineBlockRef.graphRoots` 与向后兼容的 `tineBlockRef.graphRoot`）；
 * 2. 遍历全部 `vscode.workspace.workspaceFolders` 自动探测所有合法图谱；
 * 3. **合并去重**而非「有显式配置就屏蔽工作区探测」：避免老用户在全局
 *    `settings.json` 配过单个 `graphRoot` 后，在多根工作区新增第二个图谱时被静默跳过；
 * 4. 当工作区为空且未收集到有效图谱（用户直接打开单个 `.md` 文件）时，
 *    通过 `activeTextEditor` 向上探测兜底。
 */

import * as vscode from 'vscode';

import { detectGraphRoot, nodePathProbe } from '../core/graphLocator';
import { t } from '../core/i18n';
import { isPathWithinRoot, normalizeGraphKey } from '../core/multiGraph';

/** 探测所需的日志出口。 */
type Logger = (message: string) => void;

/** 按平台规范化 key 去重，保留首次出现的原始大小写路径用于展示与 Uri。 */
function dedupeRoots(roots: readonly string[]): string[] {
	const seen = new Map<string, string>();
	for (const root of roots) {
		const trimmed = root.trim();
		if (!trimmed) {
			continue;
		}
		const key = normalizeGraphKey(trimmed);
		if (!seen.has(key)) {
			seen.set(key, trimmed);
		}
	}
	return [...seen.values()];
}

/**
 * 解析当前应加载的全部图谱根目录列表。
 *
 * 同步实现是刻意的：探测本身只是几次 statSync，没有真正的异步工作。
 *
 * 合并策略说明：
 * - 显式配置中存在且为目录的路径全部纳入；不存在的记警告日志并跳过，
 *   避免为失效路径创建无效 watcher。
 * - 同时遍历所有 `workspaceFolders` 自动探测图谱并合并去重，保证多根工作区
 *   新增图谱不会被老用户全局 `tineBlockRef.graphRoot` 静默屏蔽。
 */
export function resolveGraphRoots(log: Logger): string[] {
	const vscodeConfig = vscode.workspace.getConfiguration('tineBlockRef');
	const configuredList = vscodeConfig
		.get<string[]>('graphRoots', [])
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
	const configuredSingle = vscodeConfig.get<string>('graphRoot', '').trim();

	const explicitRaw = dedupeRoots([
		...configuredList,
		...(configuredSingle ? [configuredSingle] : []),
	]);

	const validExplicit: string[] = [];
	for (const dir of explicitRaw) {
		if (!nodePathProbe.isDirectory(dir)) {
			log(
				t(
					'[Warning] The configured graph directory does not exist: {0}\n' +
						'          Run the "Select Tine Graph Directory" command to set it again.',
					dir,
				),
			);
			continue;
		}
		validExplicit.push(dir);
	}

	const workspaceDetected: string[] = [];
	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		const root = detectGraphRoot(folder.uri.fsPath, nodePathProbe);
		if (root) {
			workspaceDetected.push(root);
		}
	}

	const merged = dedupeRoots([...validExplicit, ...workspaceDetected]);

	// 若合并后已有有效图谱，就直接返回；仅在「工作区为空且没有显式配置」等空列表场景下用当前文件兜底。
	if (merged.length > 0) {
		return merged;
	}

	const active = vscode.window.activeTextEditor?.document.uri;
	if (active && active.scheme === 'file') {
		const fromActive = detectGraphRoot(active.fsPath, nodePathProbe);
		if (fromActive) {
			return [fromActive];
		}
	}

	return [];
}

/**
 * 兼容旧单图谱调用：返回第一个解析到的图谱根目录。
 */
export function resolveGraphRoot(log: Logger): string | undefined {
	return resolveGraphRoots(log)[0];
}

/**
 * 从当前工作区自动探测第一个图谱根目录（兼容旧单图谱调用）。
 */
export function detectGraphRootFromWorkspace(): string | undefined {
	const active = vscode.window.activeTextEditor?.document.uri;
	if (active && active.scheme === 'file') {
		const fromActive = detectGraphRoot(active.fsPath, nodePathProbe);
		if (fromActive) {
			return fromActive;
		}
	}

	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		const detected = detectGraphRoot(folder.uri.fsPath, nodePathProbe);
		if (detected) {
			return detected;
		}
	}

	return undefined;
}

/** 判断某路径是否位于当前任一个工作区文件夹之内。 */
export function isUnderAnyWorkspaceFolder(target: string): boolean {
	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		if (isPathWithinRoot(target, folder.uri.fsPath)) {
			return true;
		}
	}
	return false;
}
