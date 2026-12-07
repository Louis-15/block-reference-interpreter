/**
 * VS Code 文件系统适配。
 *
 * 为什么统一走 `vscode.workspace.fs` 而不是 `node:fs`：
 * 远程工作区（SSH / WSL / Codespaces）里这些文件只存在于远端，
 * 本地磁盘读不到。目录数远小于文件数，额外的往返开销可以忽略。
 *
 * 独立成文件的另一个原因：这两个函数被索引、{@link documentText} 与
 * 重放逻辑共同使用，放在 `indexService.ts` 里会让那个文件无谓地膨胀。
 */

import * as vscode from 'vscode';

import type { DirectoryEntry } from '../core/graphFiles';

/** 读取文件为 UTF-8 文本。 */
export async function readFileText(filePath: string): Promise<string> {
	const data = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
	return new TextDecoder('utf-8').decode(data);
}

/**
 * 读取一个目录的条目（只保留名字与「是否目录 / 是否文件」）。
 *
 * 单个条目类型未知（软链接等）时按「既非目录也非文件」处理，
 * 遍历器会跳过它——宁可漏掉一个链表，也不要在别处误报引用。
 */
export async function readDirectoryEntries(absoluteDirectory: string): Promise<DirectoryEntry[]> {
	const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(absoluteDirectory));
	return entries.map(([name, type]) => ({
		name,
		isDirectory: (type & vscode.FileType.Directory) !== 0,
		isFile: (type & vscode.FileType.File) !== 0,
	}));
}
