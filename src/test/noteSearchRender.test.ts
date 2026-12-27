import { describe, expect, it } from 'vitest';

import { GraphIndex } from '../core/graphIndex';
import { buildGraphLinkSnapshot } from '../core/noteLinks';
import { findNotes, listTags } from '../core/noteSearch';
import { renderNoteFind, renderTagList } from '../core/noteSearchRender';
import { parseOutlineListTree } from '../core/outlineListTree';

describe('noteSearchRender 渲染与预算截断', () => {
	it('渲染 #tagList 双大纲（纯 Logseq - 列表，无制表线）', async () => {
		const index = new GraphIndex();
		await index.rebuild(['d:/v/pages/索引.md', 'd:/v/pages/a.md'], async (fp) =>
			fp.endsWith('索引.md') ? '- [[a]]\n' : 'tags:: 人物\n- 正文\n',
		);
		const tagTree = parseOutlineListTree('- 人物\n  - 悬空\n', { stripHashPrefix: true });
		const mocTree = parseOutlineListTree('index:: 索引\n- 索引\n', { inferSingleRootAsIndex: true });
		const snap = buildGraphLinkSnapshot('d:/v', index);
		const list = listTags('v', snap, tagTree, mocTree, true);
		const text = renderTagList(list, { includeIssues: true });

		expect(text).toContain('- 人物 (1)');
		expect(text).toContain('- 索引 (1)');
		// 根节点已包含 index:: 索引时，只渲染一次 [总入口]
		expect(text.match(/- 索引 \(1\) \[总入口\]/g)?.length).toBe(1);
		// 关键检查项为 0 时也应显式打印 0，避免调用方误判
		expect(text).toContain('未登记标签：0');
		expect(text).toContain('moc-tree.md 中不存在的目录页：0');
		expect(text).not.toContain('├─');
		expect(text).not.toContain('└─');
	});

	it('渲染 #noteFind 并在超预算时显式提示截断', async () => {
		const index = new GraphIndex();
		const paths = Array.from({ length: 15 }, (_, i) => `d:/v/pages/note-${i}.md`);
		await index.rebuild(paths, async (fp) => `tags:: 测试\n- 内容 ${fp}\n`);
		const snap = buildGraphLinkSnapshot('d:/v', index);
		const result = findNotes(snap, { tags: ['测试'] });
		const full = renderNoteFind(result, { maxChars: 20000 });
		expect(full).toContain('note-0');

		const capped = renderNoteFind(result, { maxChars: 180 });
		expect(capped.length).toBeLessThanOrEqual(220);
		expect(capped).toContain('180');

		// 命中总数 > limit 时显式输出总数与当前显示条数，省去 AI 再次试探。
		const limited = findNotes(snap, { tags: ['测试'], limit: 3 });
		const limitedText = renderNoteFind(limited);
		expect(limitedText).toContain('找到 15 篇笔记，当前显示前 3 篇');
	});

	it('分隔符体检提示明确写明全角逗号与 tag-tree.md 豁免方式', async () => {
		const index = new GraphIndex();
		await index.rebuild(['d:/v/pages/a.md'], async () => 'tags:: 喜剧、笑点\n- 正文\n');
		const snap = buildGraphLinkSnapshot('d:/v', index);
		const text = renderTagList(listTags('v', snap, undefined, undefined, true), { includeIssues: true });
		expect(text).toContain('全角 `，`');
		expect(text).toContain('tag-tree.md');
	});

	it('渲染三类概念桥梁提示与已建页概念桥梁 related 头部说明', async () => {
		const index = new GraphIndex();
		await index.rebuild(
			[
				'd:/v/pages/痴情空.md',
				'd:/v/pages/痴情短.md',
				'd:/v/pages/r1.md',
				'd:/v/pages/r2.md',
				'd:/v/pages/r3.md',
			],
			async (fp) => {
				if (fp.endsWith('痴情空.md')) return 'tags:: 人设标签\n';
				if (fp.endsWith('痴情短.md')) return 'tags:: 人设标签\n- 为爱执着。\n';
				return '- [[痴情未建]] [[痴情空]] [[痴情短]]\n';
			},
		);
		const snap = buildGraphLinkSnapshot('d:/v', index);
		const searchText = renderNoteFind(findNotes(snap, { query: '痴情' }));
		expect(searchText).toContain('命中的概念桥梁：');
		expect(searchText).toContain('未建页');
		expect(searchText).toContain('空占位页');
		expect(searchText).toContain('短页 · 5 字');

		const relText = renderNoteFind(findNotes(snap, { relatedTo: '痴情短' }));
		expect(relText).toContain('直接引用它的笔记已置顶');
		expect(relText).toContain('短页 · 5 字');
	});

	it('单传 inMoc 骨架模式显式提示 maxMocDepth 不会展开篇目列表', () => {
		const text = renderNoteFind({
			mode: 'skeleton',
			mocName: '开车',
			hits: [],
			skeleton: [{ title: '1 间接开车', validNoteCount: 8, conceptCount: 3, subMocs: [] }],
		});
		expect(text).toContain('只返回骨架计数');
		expect(text).toContain('maxMocDepth');
	});
});
