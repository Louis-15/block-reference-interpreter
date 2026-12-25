import { describe, expect, it } from 'vitest';

import { GraphIndex } from '../core/graphIndex';
import { buildGraphLinkSnapshot } from '../core/noteLinks';
import { findNotes, listTags } from '../core/noteSearch';
import { parseOutlineListTree } from '../core/outlineListTree';

async function makeSearchGraph() {
	const index = new GraphIndex();
	const files = new Map<string, string>([
		['d:/vault/pages/索引.md', '- [[事业线]]\n- [[人设标签]]\n'],
		['d:/vault/pages/事业线.md', 'tags:: 事业线\n- 主线\n  - [[逆袭]]\n'],
		['d:/vault/pages/人设标签.md', '- [[傲娇]]\n- [[高冷]]\n'],
		[
			'd:/vault/pages/傲娇.md',
			'tags:: 人物，人设标签\n- 嘴硬心软 情绪反差\n- [[挑逗、撩拨]]\n',
		],
		[
			'd:/vault/pages/高冷.md',
			'tags:: 人物，人设标签\n- [[挑逗、撩拨]]\n- ((11111111-1111-4111-8111-111111111111))\n',
		],
		[
			'd:/vault/pages/逆袭.md',
			[
				'tags:: 事业线',
				'- 标题逆袭',
				'  id:: 11111111-1111-4111-8111-111111111111',
				'- 逆袭 关键词',
			].join('\n'),
		],
		[
			'd:/vault/pages/长笔记分散.md',
			[
				'- 嘴硬 ' + '占位 '.repeat(20),
				'- 无关段落',
				'- 情绪反差 ' + '填充 '.repeat(20),
			].join('\n'),
		],
		['d:/vault/pages/孤立页.md', '- 独自存在\n'],
		['d:/vault/pages/空占位.md', '-\n  -\n'],
	]);
	await index.rebuild([...files.keys()], async (fp) => files.get(fp) ?? '');
	const tagTree = parseOutlineListTree(['- 人物', '  - 人设标签', '- 事业线'].join('\n'), {
		stripHashPrefix: true,
	});
	const mocTree = parseOutlineListTree(['index:: 索引', '', '- 事业线', '- 人设标签'].join('\n'), {
		inferSingleRootAsIndex: true,
	});
	const snap = buildGraphLinkSnapshot('d:/vault', index);
	return { snap, tagTree, mocTree };
}

describe('noteSearch 全部组合语义', () => {
	it('全空返回 usage 提示，仅 inMoc 返回骨架', async () => {
		const { snap, tagTree, mocTree } = await makeSearchGraph();
		expect(findNotes(snap, {}, tagTree, mocTree).mode).toBe('usage');
		const sk = findNotes(snap, { inMoc: '索引' }, tagTree, mocTree);
		expect(sk.mode).toBe('skeleton');
		expect(sk.skeleton?.length).toBeGreaterThan(0);
	});

	it('普通 query 同区共现优先于分散正文，0 命中提供部分词兜底', async () => {
		const { snap, tagTree, mocTree } = await makeSearchGraph();
		const res = findNotes(snap, { query: '嘴硬 情绪反差' }, tagTree, mocTree);
		expect(res.hits[0]?.pageName).toBe('傲娇');
		expect(res.hits[0]!.score).toBeGreaterThan(
			res.hits.find((h) => h.pageName === '长笔记分散')?.score ?? 0,
		);

		const miss = findNotes(snap, { query: '嘴硬 不存在的词' }, tagTree, mocTree);
		expect(miss.hits.length).toBe(0);
		expect(miss.fallbackPartialHits?.some((h) => h.pageName === '傲娇')).toBe(true);
		// 标题命中部分词的笔记必须排在仅正文命中之前，不能退化成字典序。
		const partialTitle = findNotes(snap, { query: '逆袭 不存在的词' }, tagTree, mocTree);
		expect(partialTitle.fallbackPartialHits?.[0]?.pageName).toBe('逆袭');
	});

	it('命中超过 limit 时正确回填 totalHitCount', async () => {
		const { snap, tagTree, mocTree } = await makeSearchGraph();
		const capped = findNotes(snap, { tags: ['事业线'], limit: 1 }, tagTree, mocTree);
		expect(capped.hits.length).toBe(1);
		expect(capped.totalHitCount).toBe(2);
	});

	it('tags 支持同名主题页置顶、includeChildren 与建议标签', async () => {
		const { snap, tagTree, mocTree } = await makeSearchGraph();
		const sameName = findNotes(snap, { tags: ['事业线'] }, tagTree, mocTree);
		expect(sameName.hits[0]?.pageName).toBe('事业线');
		expect(sameName.hits[0]?.isSameNameTopicPage).toBe(true);

		const expanded = findNotes(snap, { tags: ['人物'], includeChildren: true }, tagTree, mocTree);
		expect(expanded.hits.length).toBeGreaterThanOrEqual(2);

		const typo = findNotes(snap, { tags: ['人设'] }, tagTree, mocTree);
		expect(typo.hits.length).toBe(0);
		expect(typo.suggestedTags).toContain('人设标签');
	});

	it('relatedTo 涵盖共享概念桥、概念桥梁反链直查与孤立页兜底', async () => {
		const { snap, tagTree, mocTree } = await makeSearchGraph();
		const rel = findNotes(snap, { relatedTo: '傲娇' }, tagTree, mocTree);
		expect(rel.hits.some((h) => h.pageName === '高冷' && h.reasons.some((r) => r.includes('共享概念桥')))).toBe(true);

		const ghost = findNotes(snap, { relatedTo: '挑逗、撩拨' }, tagTree, mocTree);
		expect(ghost.mode).toBe('concept-backlinks');
		expect(ghost.hits.map((h) => h.pageName).sort()).toEqual(['傲娇', '高冷']);

		const iso = findNotes(snap, { relatedTo: '孤立页' }, tagTree, mocTree);
		expect(iso.isIsolatedNote).toBe(true);
	});

	it('relatedTo + inMoc 直接关联少于 3 条时附骨架，listTags 排除占位页', async () => {
		const { snap, tagTree, mocTree } = await makeSearchGraph();
		const cross = findNotes(snap, { relatedTo: '傲娇', inMoc: '事业线' }, tagTree, mocTree);
		expect(cross.fallbackSkeleton?.length).toBeGreaterThan(0);

		const list = listTags('vault', snap, tagTree, mocTree, true);
		expect(list.validNoteCount).toBe(8);
		expect(list.tagCounts.get('事业线')?.count).toBe(2);
	});

	it('已建页概念桥梁（空页与短页）参与共享概念桥、入链置顶并排除已登记 MOC', async () => {
		const index = new GraphIndex();
		const files = new Map<string, string>([
			['d:/vault/pages/索引.md', '- [[短目录]]\n'],
			['d:/vault/pages/短目录.md', '- 目录短页\n'],
			['d:/vault/pages/谋士.md', 'tags:: 人设标签\n'],
			['d:/vault/pages/痴情.md', 'tags:: 人设标签\n- 为爱执着。\n'],
			['d:/vault/pages/A.md', 'tags:: 剧情\n- [[谋士]] [[痴情]] [[短目录]]\n'],
			['d:/vault/pages/B.md', 'tags:: 剧情\n- [[谋士]] [[痴情]] [[短目录]]\n'],
			['d:/vault/pages/C.md', '- [[痴情]] [[短目录]]\n'],
			['d:/vault/pages/无关同标.md', 'tags:: 人设标签\n- 与痴情毫无引用关系。\n'],
		]);
		await index.rebuild([...files.keys()], async (fp) => files.get(fp) ?? '');
		const mocTree = parseOutlineListTree(['index:: 索引', '- 短目录'].join('\n'), {
			inferSingleRootAsIndex: true,
		});
		const snap = buildGraphLinkSnapshot('d:/vault', index);

		// A 和 B 共享空页概念桥 [[谋士]] 与短页概念桥 [[痴情]]，但不应把已登记目录 [[短目录]] 当成概念桥。
		const relA = findNotes(snap, { relatedTo: 'A' }, undefined, mocTree);
		const hitB = relA.hits.find((h) => h.pageName === 'B');
		expect(hitB?.reasons.some((r) => r.includes('共享概念桥: [[谋士]]'))).toBe(true);
		expect(hitB?.reasons.some((r) => r.includes('共享概念桥: [[痴情]]'))).toBe(true);
		expect(hitB?.reasons.some((r) => r.includes('短目录'))).toBe(false);

		// relatedTo 点名查已建页短概念桥「痴情」：走 related 模式、带 conceptBridge 元信息，且直接引用排在仅共享标签之前。
		const relChiqing = findNotes(snap, { relatedTo: '痴情' }, undefined, mocTree);
		expect(relChiqing.mode).toBe('related');
		expect(relChiqing.conceptBridge?.status).toBe('short');
		expect(relChiqing.conceptBridge?.refCount).toBe(3);
		const directNames = relChiqing.hits.slice(0, 3).map((h) => h.pageName).sort();
		expect(directNames).toEqual(['A', 'B', 'C']);
		const unrelatedIdx = relChiqing.hits.findIndex((h) => h.pageName === '无关同标');
		expect(unrelatedIdx).toBeGreaterThanOrEqual(3);

		// query 命中短页概念桥时返回 conceptHints，且排除已登记 MOC 目录页。
		const hintRes = findNotes(snap, { query: '痴情' }, undefined, mocTree);
		expect(hintRes.conceptHints?.some((h) => h.name === '痴情' && h.status === 'short')).toBe(true);
		const mocHintRes = findNotes(snap, { query: '短目录' }, undefined, mocTree);
		expect(mocHintRes.conceptHints?.some((h) => h.name === '短目录') ?? false).toBe(false);
	});
});
