/**
 * 图谱根目录探测（VS Code 侧）。
 *
 * 纯探测算法在 `core/graphLocator`；这里只负责决定「用哪个」：
 * 配置值优先，其次从当前工作区/活动编辑器自动识别。
 *
 * 独立成文件的原因：这段逻辑与索引生命周期无关，
 * 且被初始化、工作区切换、配置变更三条路径共用。
 */

import * as path from 'node:path';

import * as vscode from 'vscode';

import { detectGraphRoot, nodePathProbe } from '../core/graphLocator';
import { t } from '../core/i18n';

/** 探测所需的日志出口。 */
type Logger = (message: string) => void;

/**
 * 解析图谱根：配置值优先，其次从工作区自动探测。
 *
 * 同步实现是刻意的：探测本身只是几次 statSync，没有真正的异步工作，
 * 套 async 会让人误以为需要 await，反而容易在调用处漏写。
 */
export function resolveGraphRoot(log: Logger): string | undefined {
	const vscodeConfig = vscode.workspace.getConfiguration('tineBlockRef');
	const configured = vscodeConfig.get<string>('graphRoot', '').trim();

	if (configured) {
		// 配置了但目录不存在时明确告知，避免用户对着空索引干等。
		if (!nodePathProbe.isDirectory(configured)) {
			log(
				t(
					'[Warning] The configured graph directory does not exist: {0}\n' +
						'          Run the "Select Tine Graph Directory" command to set it again.',
					configured,
				),
			);
		}
		return configured;
	}

	return detectGraphRootFromWorkspace();
}

/**
 * 从当前工作区自动探测图谱根目录。
 *
 * 探测顺序（先精确后兜底）：
 * 1. 当前编辑器所在文件向上找 —— 用户正在看的笔记属于哪个图谱，就用哪个；
 * 2. 逐个工作区文件夹向上找 —— 覆盖「刚打开文件夹、还没打开任何文件」的情况。
 *
 * 优先第 1 条的原因：同时打开多个笔记库时，用户意图通常是「我正在编辑的这个」，
 * 而不是「文件夹列表里的第一个」。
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
		const relative = path.relative(folder.uri.fsPath, target);
		// 不以 .. 开头即为「在其内部或就是它本身」。
		if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
			return true;
		}
	}
	return false;
}
