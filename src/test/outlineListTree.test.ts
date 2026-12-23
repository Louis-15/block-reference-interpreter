import { describe, expect, it } from 'vitest';

import {
	collectAncestors,
	collectDescendants,
	parseOutlineListTree,
	renderOutlineListTree,
} from '../core/outlineListTree';

describe('outlineListTree 纯 Logseq 大纲树解析', () => {
	it('兼容 2 空格、4 空格、Tab 混用与多层嵌套', () => {
		const tree = parseOutlineListTree(
			[
				'- 人物',
				'  - 人设标签',
				'    - 性格（反差）',
				'\t\t- [[主角|主角别名]]',
			].join('\n'),
		);
		expect(tree.roots).toEqual(['人物']);
		expect(tree.childrenOf.get('人物')).toEqual(['人设标签']);
		expect(tree.childrenOf.get('人设标签')).toEqual(['性格（反差）']);
		expect(tree.childrenOf.get('性格（反差）')).toEqual(['主角']);
	});

	it('提取前言区 index::（兼容 [[索引]]），未写时唯一顶级节点自动为总入口', () => {
		const explicit = parseOutlineListTree(
			['index:: [[索引]]', '', '- 事业线', '- 爱情线'].join('\n'),
			{ inferSingleRootAsIndex: true },
		);
		expect(explicit.explicitIndexPage).toBe('索引');
		expect(explicit.indexPage).toBe('索引');

		const inferred = parseOutlineListTree(['- 索引', '  - 事业线'].join('\n'), {
			inferSingleRootAsIndex: true,
		});
		expect(inferred.explicitIndexPage).toBeUndefined();
		expect(inferred.indexPage).toBe('索引');

		const multiRoot = parseOutlineListTree(['- 事业线', '- 爱情线'].join('\n'), {
			inferSingleRootAsIndex: true,
		});
		expect(multiRoot.indexPage).toBeUndefined();
	});

	it('跳过顶格 # 标题与空 - 块，并将有效 - 子块上移不丢失', () => {
		const tree = parseOutlineListTree(
			[
				'# 故事结构分组',
				'  - 事业线',
				'  -',
				'    - 一级结构步骤',
				'- 人物',
				'  -',
				'    - 人设标签',
			].join('\n'),
			{ stripHashPrefix: true },
		);
		expect(tree.roots).toEqual(['事业线', '一级结构步骤', '人物']);
		expect(tree.childrenOf.get('人物')).toEqual(['人设标签']);
		expect(tree.allNodes.has('故事结构分组')).toBe(false);
	});

	it('支持多父去重、环检测、后代/祖先收集及纯 Logseq - 渲染', () => {
		const tree = parseOutlineListTree(
			[
				'- A',
				'  - B',
				'    - C',
				'      - A',
				'- D',
				'  - C',
			].join('\n'),
		);
		expect(tree.cycles.length).toBe(1);
		expect(tree.parentsOf.get('c')).toEqual(['b', 'd']);
		expect([...collectDescendants(tree, 'a')]).toEqual(['b', 'c']);
		expect([...collectAncestors(tree, 'c')].sort()).toEqual(['a', 'b', 'd']);

		const rendered = renderOutlineListTree(tree, (name) => `${name}(1)`);
		expect(rendered.every((line) => /^\s*- /.test(line))).toBe(true);
		expect(rendered.some((line) => line.includes('[环]'))).toBe(true);
	});
});
