import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseMarkdown } from '../core/blockParser';
import { GraphIndex } from '../core/graphIndex';
import {
	buildGraphLinkSnapshot,
	cleanBreadcrumbText,
	getFileNoteSignals,
	isAssistantConfigPath,
	resolvePageSelector,
} from '../core/noteLinks';

describe('noteLinks 信号提取、概念桥梁与快照组装', () => {
	it('跳过围栏、行内代码、高亮伪链接与纯锚点，并截断别名与小节', () => {
		const parsed = parseMarkdown(
			'd:/vault/pages/test.md',
			[
				'tags:: 人设标签',
				'- 正常 [[傲娇|傲娇别名]] （反差）',
				'- 小节 [[事业线#第一章]]',
				'- 高亮 [[$red]]==重点== 与 [[_green]]',
				'- 锚点 [[#本地标题]]',
				'- 行内代码 `[[不应提取]]`',
				'- ```md',
				'  [[围栏里也不提取]]',
				'  ```',
				'- 未建页 [[挑逗、撩拨]] （概念桥）',
			].join('\n'),
		);

		const signals = getFileNoteSignals(parsed);
		expect(signals.wikiLinks.map((l) => l.targetName)).toEqual([
			'傲娇',
			'事业线',
			'挑逗、撩拨',
		]);
		expect(signals.wikiLinks[0]?.note).toBe('反差');
		expect(signals.wikiLinks[2]?.note).toBe('概念桥');
		expect(cleanBreadcrumbText('[[$red]]==重点== 与 [[傲娇|傲娇人设]] ((66c73a56-ddda-44d2-80dd-009e44406fd4))')).toBe(
			'重点 与 傲娇人设',
		);
	});

	it('识别占位页、Tine 系统页与 outline-assistant/ 配置目录硬排除', () => {
		const emptyParsed = parseMarkdown('d:/vault/pages/empty.md', 'tags:: A\n-\n  -\n');
		expect(getFileNoteSignals(emptyParsed).isPlaceholder).toBe(true);

		const sysParsed = parseMarkdown('d:/vault/pages/Favorites.md', 'tine/favorites:: true\n- [[傲娇]]\n');
		expect(getFileNoteSignals(sysParsed).isSystemPage).toBe(true);

		// 分别显式按 win32 与 linux 语义校验配置目录硬排除（兼容 Windows 盘符大小写与 POSIX 路径）。
		expect(isAssistantConfigPath('D:/vault/outline-assistant/tag-tree.md', 'd:/vault', 'win32')).toBe(true);
		expect(isAssistantConfigPath('d:/vault/OUTLINE-ASSISTANT/moc-tree.md', 'd:/vault', 'win32')).toBe(true);
		expect(isAssistantConfigPath('d:/vault/pages/normal.md', 'd:/vault', 'win32')).toBe(false);
		expect(isAssistantConfigPath('/vault/outline-assistant/tag-tree.md', '/vault', 'linux')).toBe(true);
		expect(isAssistantConfigPath('/vault/OUTLINE-ASSISTANT/moc-tree.md', '/vault', 'linux')).toBe(true);
		expect(isAssistantConfigPath('/vault/pages/normal.md', '/vault', 'linux')).toBe(false);
	});

	it('支持 ___ 与 / 双向解析、概念桥梁反链映射、overrides 图谱过滤与路径去重', async () => {
		const isWin = process.platform === 'win32';
		const vaultRoot = isWin ? 'd:\\vault' : '/vault';
		const otherRoot = isWin ? 'd:\\other' : '/other';
		const ruleFile = path.join(vaultRoot, 'pages', '社会规则___制度.md');
		const noteA = path.join(vaultRoot, 'pages', 'A.md');
		// Windows 下额外用大写盘符测试大小写去重；POSIX 下用同一规范路径测试未保存覆盖去重。
		const noteAOverride = isWin ? 'D:\\vault\\pages\\A.md' : noteA;
		const configFile = path.join(vaultRoot, 'outline-assistant', 'tag-tree.md');
		const otherFile = path.join(otherRoot, 'pages', 'X.md');

		const index = new GraphIndex();
		const files = new Map<string, string>([
			[ruleFile, 'title:: 社会规则/制度\n- 引用 [[挑逗、撩拨]]\n'],
			[noteA, '- 引用 [[社会规则/制度]] 与 [[挑逗、撩拨]]\n'],
			[configFile, '- 误混入\n'],
		]);
		await index.rebuild([...files.keys()], async (fp) => files.get(fp) ?? '');

		const overrides = new Map([
			[noteAOverride, parseMarkdown(noteAOverride, '- 未保存 [[挑逗、撩拨]]\n')],
			[otherFile, parseMarkdown(otherFile, '- 串库\n')],
		]);

		const rootPrefix = (isWin ? vaultRoot.toLowerCase() : vaultRoot) + path.sep;
		const snap = buildGraphLinkSnapshot(
			vaultRoot,
			index,
			overrides,
			(fp) => (isWin ? fp.toLowerCase() : fp).startsWith(rootPrefix),
		);

		expect(snap.pagesByKey.size).toBe(2);
		expect(resolvePageSelector(snap, '社会规则/制度')?.pageName).toBe('社会规则/制度');
		expect(resolvePageSelector(snap, '社会规则___制度')?.pageName).toBe('社会规则/制度');
		expect(snap.ghostConceptInLinks.get('挑逗、撩拨')?.size).toBe(2);
	});

	it('识别三类概念桥梁：未建页(≥1)、空占位页(≥1)、短页(≤150字且≥3引用)', async () => {
		const index = new GraphIndex();
		const files = new Map<string, string>([
			['d:/vault/pages/空桥.md', 'tags:: 人设标签\n'],
			['d:/vault/pages/短桥.md', 'tags:: 人设标签\n- 只有一句话定义。\n'],
			['d:/vault/pages/低引短页.md', 'tags:: 人设标签\n- 只被两篇引用。\n'],
			['d:/vault/pages/长页.md', `- ${'正文'.repeat(100)}\n`],
			['d:/vault/pages/R1.md', '- [[未建桥]] [[空桥]] [[短桥]] [[低引短页]] [[长页]]\n'],
			['d:/vault/pages/R2.md', '- [[短桥]] [[低引短页]] [[长页]]\n'],
			['d:/vault/pages/R3.md', '- [[短桥]] [[长页]]\n'],
		]);
		await index.rebuild([...files.keys()], async (fp) => files.get(fp) ?? '');
		const snap = buildGraphLinkSnapshot('d:/vault', index);

		expect(snap.conceptBridges.get('c:未建桥')?.status).toBe('missing');

		const emptyKey = snap.pageToConceptBridgeKey.get(resolvePageSelector(snap, '空桥')!.pathKey);
		expect(emptyKey).toBeDefined();
		expect(snap.conceptBridges.get(emptyKey!)?.status).toBe('placeholder');
		expect(snap.conceptBridges.get(emptyKey!)?.refCount).toBe(1);

		const shortKey = snap.pageToConceptBridgeKey.get(resolvePageSelector(snap, '短桥')!.pathKey);
		expect(shortKey).toBeDefined();
		expect(snap.conceptBridges.get(shortKey!)?.status).toBe('short');
		expect(snap.conceptBridges.get(shortKey!)?.refCount).toBe(3);

		expect(snap.pageToConceptBridgeKey.has(resolvePageSelector(snap, '低引短页')!.pathKey)).toBe(false);
		expect(snap.pageToConceptBridgeKey.has(resolvePageSelector(snap, '长页')!.pathKey)).toBe(false);
		expect(resolvePageSelector(snap, '空桥')!.signals.bodyCharCount).toBe(0);
	});
});
