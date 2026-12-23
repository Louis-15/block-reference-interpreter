import { describe, expect, it } from 'vitest';

import { parseMarkdown } from '../core/blockParser';
import {
	hasSuspectedBadSeparator,
	normalizeTagName,
	parsePageTags,
	splitTagValue,
} from '../core/pageTags';

describe('pageTags 页面标签解析与归一化', () => {
	it('按固定顺序剥离引号、# 与成对 [[ ]]，绝不剥中文括号', () => {
		expect(normalizeTagName('  "#[[戏剧标签]]"  ')).toBe('戏剧标签');
		expect(normalizeTagName('[[#人设标签]]')).toBe('人设标签');
		expect(normalizeTagName('[[喜剧、笑点]]')).toBe('喜剧、笑点');
		expect(normalizeTagName('情绪（反差）')).toBe('情绪（反差）');
		expect(normalizeTagName('  "[[人设（主线）]]" ')).toBe('人设（主线）');
	});

	it('只按半角 , 与全角 ， 切分，不拆顿号、空格或分号', () => {
		expect(splitTagValue('人设标签，喜剧、笑点, 事业线')).toEqual([
			'人设标签',
			'喜剧、笑点',
			'事业线',
		]);
		expect(splitTagValue('标签A 标签B;标签C')).toEqual(['标签A 标签B;标签C']);
		expect(splitTagValue('Foo，foo，#FOO')).toEqual(['Foo']);
	});

	it('仅解析前言区 tags::，支持多行合并与大小写去重，忽略块级 tags::', () => {
		const parsed = parseMarkdown(
			'pages/demo.md',
			[
				'tags:: 人设标签，戏剧标签',
				'TAGS:: 戏剧标签, POV',
				'- 正文块',
				'  tags:: 块级不应计入',
			].join('\n'),
		);
		expect(parsePageTags(parsed)).toEqual(['人设标签', '戏剧标签', 'POV']);
	});

	it('疑似误用分隔符检查：已登记在 tag-tree.md 的含顿号标签不报警', () => {
		const known = new Set(['喜剧、笑点']);
		expect(hasSuspectedBadSeparator('喜剧、笑点', known)).toBe(false);
		expect(hasSuspectedBadSeparator('喜剧、笑点')).toBe(true);
		expect(hasSuspectedBadSeparator('人设 戏剧', known)).toBe(true);
		expect(hasSuspectedBadSeparator('人设;戏剧', known)).toBe(true);
		expect(hasSuspectedBadSeparator('情绪（反差）', known)).toBe(false);
	});
});
