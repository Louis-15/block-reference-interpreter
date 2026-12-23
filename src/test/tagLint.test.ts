import { describe, expect, it } from 'vitest';

import { parseOutlineListTree } from '../core/outlineListTree';
import { auditMocTree, auditTags } from '../core/tagLint';

describe('tagLint 标签树与目录树体检', () => {
	it('检测未登记、缺父、悬空、环、疑似误用分隔符与大小写差异', () => {
		const tagTree = parseOutlineListTree(
			[
				'- 人物',
				'  - 人设标签',
				'- 喜剧、笑点',
				'- 悬空标签',
				'- 环A',
				'  - 环B',
				'    - 环A',
			].join('\n'),
			{ stripHashPrefix: true },
		);

		const notes = [
			{ displayPath: 'pages/a.md', tags: ['人设标签', '未登记标签', '喜剧、笑点'] },
			{ displayPath: 'pages/b.md', tags: ['人物', '人设标签', '误用A、误用B'] },
			{ displayPath: 'pages/c.md', tags: ['人物', 'PEOPLE'] },
			{ displayPath: 'pages/d.md', tags: ['people'] },
		];

		const report = auditTags(notes, tagTree);
		expect(report.unregisteredTags.map((x) => x.tag)).toContain('未登记标签');
		expect(report.missingParentIssues).toEqual([
			{
				filePath: 'pages/a.md',
				childTag: '人设标签',
				missingParents: ['人物'],
			},
		]);
		expect(report.danglingTreeTags).toContain('悬空标签');
		expect(report.treeCycles.length).toBe(1);
		expect(report.suspectedBadSeparators.map((x) => x.tag)).toEqual(['误用A、误用B']);
		expect(report.caseMismatches).toEqual([{ canonical: 'PEOPLE', variant: 'people', count: 1 }]);
	});

	it('无 tag-tree.md 时不将所有标签误报为未登记', () => {
		const report = auditTags([{ displayPath: 'pages/a.md', tags: ['正常标签', '错A 错B'] }]);
		expect(report.unregisteredTags).toEqual([]);
		expect(report.missingParentIssues).toEqual([]);
		expect(report.danglingTreeTags).toEqual([]);
		expect(report.suspectedBadSeparators.map((x) => x.tag)).toEqual(['错A 错B']);
	});

	it('体检 moc-tree.md 中不存在的 index:: 与白名单页面及环', () => {
		const mocTree = parseOutlineListTree(
			['index:: 缺失索引', '', '- 事业线', '  - 缺失目录', '  - 环X', '    - 环X'].join('\n'),
			{ inferSingleRootAsIndex: true },
		);
		const existing = new Set(['事业线', '环X']);
		const result = auditMocTree(mocTree, (name) => existing.has(name));
		expect(result.missingIndexPage).toBe('缺失索引');
		expect(result.missingMocPages).toEqual(['缺失目录']);
		expect(result.treeCycles.length).toBe(1);
	});
});
