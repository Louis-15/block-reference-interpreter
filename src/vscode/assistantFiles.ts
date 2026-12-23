/**
 * 读取图谱配置目录 `<graphRoot>/outline-assistant/` 下的 `tag-tree.md` 与 `moc-tree.md`。
 *
 * 设计要点（对齐计划第 4.1 节与第 8.3 节避坑点）：
 * - 两个文件均为可选：缺失或不可读时安静返回 `undefined`，绝不报错；
 * - 优先读取 VS Code 编辑器中已打开且可能未保存的同名文档；
 * - 匹配已打开文档时使用 `normalizeGraphKey` 做 Windows 盘符/大小写无关比较，
 *   不直接调用大小写敏感的 `findOpenDocument`。
 */

import * as path from 'node:path';
import * as vscode from 'vscode';

import { normalizeGraphKey } from '../core/multiGraph';
import { ASSISTANT_DIR_NAME } from '../core/noteSignals';
import { parseOutlineListTree, type OutlineListTree } from '../core/outlineListTree';
import { readFileText } from './workspaceFs';

/** 按归一化路径键查找编辑器里已打开的文件文档。 */
function findOpenDocumentCaseInsensitive(filePath: string): vscode.TextDocument | undefined {
	const targetKey = normalizeGraphKey(filePath);
	return vscode.workspace.textDocuments.find(
		(doc) => doc.uri.scheme === 'file' && normalizeGraphKey(doc.uri.fsPath) === targetKey,
	);
}

/** 读取单个配置大纲文件原文（编辑器未保存内容优先，磁盘兜底）。 */
async function readAssistantMarkdown(
	graphRoot: string,
	fileName: string,
): Promise<{ filePath: string; content: string } | undefined> {
	const filePath = path.join(graphRoot, ASSISTANT_DIR_NAME, fileName);
	const open = findOpenDocumentCaseInsensitive(filePath);
	if (open) {
		return { filePath, content: open.getText() };
	}
	try {
		const content = await readFileText(filePath);
		return { filePath, content };
	} catch {
		return undefined;
	}
}

/** 图谱的两份配置大纲树。 */
export interface GraphAssistantTrees {
	tagTree?: OutlineListTree;
	mocTree?: OutlineListTree;
}

/** 按需加载某个图谱的 `tag-tree.md` 与 `moc-tree.md`。 */
export async function loadGraphAssistantTrees(graphRoot: string): Promise<GraphAssistantTrees> {
	const [tagFile, mocFile] = await Promise.all([
		readAssistantMarkdown(graphRoot, 'tag-tree.md'),
		readAssistantMarkdown(graphRoot, 'moc-tree.md'),
	]);

	return {
		tagTree: tagFile
			? parseOutlineListTree(tagFile.content, {
					stripHashPrefix: true,
					filePath: tagFile.filePath,
				})
			: undefined,
		mocTree: mocFile
			? parseOutlineListTree(mocFile.content, {
					stripHashPrefix: false,
					filePath: mocFile.filePath,
					inferSingleRootAsIndex: true,
				})
			: undefined,
	};
}
