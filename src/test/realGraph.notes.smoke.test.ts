/**
 * 真实笔记库跨笔记检索冒烟测试（严格只读）。
 *
 * 约定：
 * - 不写死会随用户编辑漂移的精确数量或易变笔记名，全部通过动态抽样与宽松区间验证；
 * - 目录不存在时整个 describe 自动 skip；
 * - 绝不写入任何文件。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import { GraphIndex } from '../core/graphIndex';
import { buildGraphLinkSnapshot, isAssistantConfigPath } from '../core/noteLinks';
import { findNotes, listTags } from '../core/noteSearch';
import { renderNoteFind, renderTagList } from '../core/noteSearchRender';

const GRAPH_ROOT = process.env.TINE_GRAPH_ROOT ?? 'd:\\扁舟听雨工作室\\网文创作理论';
const graphExists = fs.existsSync(path.join(GRAPH_ROOT, 'pages'));

function listMarkdownFiles(root: string): string[] {
	const files: string[] = [];
	for (const directory of ['pages', 'journals']) {
		const full = path.join(root, directory);
		if (!fs.existsSync(full)) {
			continue;
		}
		for (const name of fs.readdirSync(full)) {
			if (name.toLowerCase().endsWith('.md')) {
				const fp = path.join(full, name);
				if (!isAssistantConfigPath(fp, root)) {
					files.push(fp);
				}
			}
		}
	}
	return files;
}

describe.skipIf(!graphExists)('真实笔记库跨笔记检索冒烟测试（只读）', () => {
	it('构建快照、listTags 降级（无配置树）、不拆含顿号标签且性能可控', async () => {
		const files = listMarkdownFiles(GRAPH_ROOT);
		const index = new GraphIndex();
		await index.rebuild(files, (fp) => fs.promises.readFile(fp, 'utf8'));

		const t0 = performance.now();
		const snapshot = buildGraphLinkSnapshot(GRAPH_ROOT, index);
		const elapsed = performance.now() - t0;

		expect(snapshot.pagesByKey.size).toBeGreaterThan(100);
		expect(snapshot.ghostConcepts.size).toBeGreaterThan(0);
		expect(elapsed).toBeLessThan(1500);

		const list = listTags('网文创作理论', snapshot, undefined, undefined, true);
		expect(list.validNoteCount).toBeGreaterThan(100);
		expect(list.taggedNoteCount).toBeGreaterThan(50);

		// 若真实库仍存在含顿号的「喜剧、笑点」标签，验证未被误拆。
		if (list.tagCounts.has('喜剧、笑点')) {
			expect(list.tagCounts.get('喜剧、笑点')!.count).toBeGreaterThan(0);
		}

		const rendered = renderTagList(list, { includeIssues: true, maxChars: 20000 });
		expect(rendered.length).toBeGreaterThan(0);
		expect(rendered.length).toBeLessThanOrEqual(20000);
		expect(rendered).not.toContain('├─');
	}, 60000);

	it('动态抽样验证 relatedTo、概念桥梁反链与输出不含 [[$red]] 高亮残骸', async () => {
		const files = listMarkdownFiles(GRAPH_ROOT);
		const index = new GraphIndex();
		await index.rebuild(files, (fp) => fs.promises.readFile(fp, 'utf8'));
		const snapshot = buildGraphLinkSnapshot(GRAPH_ROOT, index);

		// 动态挑选一篇出链最多的实体页测 relatedTo。
		const topLinked = [...snapshot.outLinks.entries()].sort((a, b) => b[1].size - a[1].size)[0];
		expect(topLinked).toBeDefined();
		const topPage = snapshot.pagesByKey.get(topLinked![0])!;

		const tRel = performance.now();
		const relResult = findNotes(snapshot, { relatedTo: topPage.pageName, limit: 15 });
		const relMs = performance.now() - tRel;
		expect(relResult.mode).toBe('related');
		expect(relResult.hits.length).toBeGreaterThan(0);
		expect(relMs).toBeLessThan(1000);

		const relText = renderNoteFind(relResult, { maxChars: 20000 });
		expect(relText).not.toContain('[[$red]]');
		expect(relText).not.toContain('[[_');

		// 动态挑选一个被引用最多的未建页概念桥梁验证反链直查。
		const topConcept = [...snapshot.ghostConceptInLinks.entries()].sort(
			(a, b) => b[1].size - a[1].size,
		)[0];
		expect(topConcept).toBeDefined();
		const conceptName = snapshot.ghostConcepts.get(topConcept![0])!;
		const conceptRes = findNotes(snapshot, { relatedTo: conceptName, limit: 10 });
		expect(conceptRes.mode).toBe('concept-backlinks');
		expect(conceptRes.hits.length).toBeGreaterThan(0);

		// 动态挑选一个被引用最多的「已建页概念桥梁（空页或短页）」验证 related 模式置顶引用。
		const topExistingBridge = [...snapshot.conceptBridges.values()]
			.filter((b) => b.pathKey && b.status !== 'missing')
			.sort((a, b) => b.refCount - a.refCount)[0];
		expect(topExistingBridge).toBeDefined();
		const existingRes = findNotes(snapshot, { relatedTo: topExistingBridge!.display, limit: 10 });
		expect(existingRes.mode).toBe('related');
		expect(existingRes.conceptBridge?.status).toBe(topExistingBridge!.status);
		expect(existingRes.hits.length).toBeGreaterThan(0);
	}, 60000);
});
