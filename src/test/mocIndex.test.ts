import { describe, expect, it } from 'vitest';

import { GraphIndex } from '../core/graphIndex';
import {
	buildMocIndex,
	buildMocSkeleton,
	computeMocSiblingScores,
	scoreMocTraversedItem,
	traverseMoc,
} from '../core/mocIndex';
import { buildGraphLinkSnapshot, resolvePageSelector } from '../core/noteLinks';
import { parseOutlineListTree } from '../core/outlineListTree';

async function makeFixture() {
	const index = new GraphIndex();
	const files = new Map<string, string>([
		['d:/vault/pages/索引.md', '- 主线\n  - [[事业线]]\n  - [[未登记普通页]]\n'],
		[
			'd:/vault/pages/事业线.md',
			[
				'- 职场模块',
				'  - [[谍战]] （代理人是女主）',
				'  - [[谍战]] （补充备注）',
				'  - [[谈判]]',
				'  - [[未建概念]]',
				'- 正文包含 谍战 关键词',
			].join('\n'),
		],
		['d:/vault/pages/谍战.md', '- 内部\n  - [[潜伏]]\n'],
		['d:/vault/pages/潜伏.md', '- 详情\n'],
		['d:/vault/pages/谈判.md', '- 详情\n'],
		['d:/vault/pages/树挂载页.md', '- 来自目录树挂载\n'],
		['d:/vault/pages/未登记普通页.md', '- [[深层不应穿透]]\n'],
		['d:/vault/pages/深层不应穿透.md', '- 隐藏\n'],
	]);
	await index.rebuild([...files.keys()], async (fp) => files.get(fp) ?? '');
	const mocTree = parseOutlineListTree(
		['index:: 索引', '', '- 事业线', '  - 谍战', '  - 树挂载页'].join('\n'),
		{ inferSingleRootAsIndex: true },
	);
	const snap = buildGraphLinkSnapshot('d:/vault', index);
	const mocIndex = buildMocIndex(snap, mocTree);
	return { snap, mocIndex };
}

describe('mocIndex 白名单目录索引、防环遍历与 5 档打分', () => {
	it('只穿透白名单目录页，不穿透普通页；合并正文边与树挂载边并去重备注', async () => {
		const { snap, mocIndex } = await makeFixture();
		const idxPage = resolvePageSelector(snap, '索引')!;

		const d1 = traverseMoc(snap, mocIndex, idxPage.pathKey, 1);
		expect(d1.items.map((i) => i.entry.label).sort()).toEqual(['事业线', '未登记普通页']);

		const d3 = traverseMoc(snap, mocIndex, idxPage.pathKey, 3);
		const labels = d3.items.map((i) => i.entry.label);
		expect(labels).toContain('谍战');
		expect(labels).toContain('潜伏');
		expect(labels).toContain('树挂载页');
		expect(labels).not.toContain('深层不应穿透');

		const mountItem = d3.items.find((i) => i.entry.label === '树挂载页');
		expect(mountItem?.viaTreeMount).toBe(true);

		const bizPage = resolvePageSelector(snap, '事业线')!;
		const spyEntry = mocIndex.entriesByMoc.get(bizPage.pathKey)?.find((e) => e.label === '谍战');
		expect(spyEntry?.notes).toEqual(['代理人是女主', '补充备注']);
	});

	it('生成骨架、同节兄弟降权与 5 档分层打分', async () => {
		const { snap, mocIndex } = await makeFixture();
		const bizPage = resolvePageSelector(snap, '事业线')!;
		const skeleton = buildMocSkeleton(snap, mocIndex, bizPage.pathKey);
		expect(skeleton.some((s) => s.title === '职场模块' && s.conceptCount === 1)).toBe(true);

		const spyPage = resolvePageSelector(snap, '谍战')!;
		const siblings = computeMocSiblingScores(mocIndex, spyPage.pathKey);
		expect(siblings.has(resolvePageSelector(snap, '谈判')!.pathKey)).toBe(true);

		const traversed = traverseMoc(snap, mocIndex, bizPage.pathKey, 2);
		const spyItem = traversed.items.find((i) => i.entry.label === '谍战')!;
		const talkItem = traversed.items.find((i) => i.entry.label === '谈判')!;

		const s1 = scoreMocTraversedItem(spyItem, ['谍战'], () => false);
		const s2 = scoreMocTraversedItem(spyItem, ['代理人'], () => false);
		const s3 = scoreMocTraversedItem(talkItem, ['职场'], () => false);
		expect(s1.score).toBe(100);
		expect(s2.score).toBe(65);
		expect(s3.score).toBe(50);
	});

	it('骨架中自带子项的顶层 [[页面]] 章节标题不重复计入（顶层）', async () => {
		const index = new GraphIndex();
		const files = new Map<string, string>([
			['d:/vault/pages/索引.md', '- [[恐惧]]\n  - [[惊悚]]\n  - [[诡异]]\n- [[散页]]\n'],
			['d:/vault/pages/恐惧.md', '- 定义\n'],
			['d:/vault/pages/惊悚.md', '- 定义\n'],
			['d:/vault/pages/诡异.md', '- 定义\n'],
			['d:/vault/pages/散页.md', '- 定义\n'],
		]);
		await index.rebuild([...files.keys()], async (fp) => files.get(fp) ?? '');
		const snap = buildGraphLinkSnapshot('d:/vault', index);
		const mocIndex = buildMocIndex(snap, undefined);
		const skeleton = buildMocSkeleton(snap, mocIndex, resolvePageSelector(snap, '索引')!.pathKey);
		const top = skeleton.find((s) => s.title === '（顶层）');
		const fear = skeleton.find((s) => s.title === '恐惧');
		expect(top?.validNoteCount).toBe(1);
		expect(fear?.validNoteCount).toBe(2);
	});
});
