/**
 * 标签树与目录树体检模块（零 `vscode` 依赖）。
 *
 * 供 `#tagList({ includeIssues: true })` 调用，产出结构化问题清单：
 * - `auditTags`：未登记标签、只带子不带父、悬空标签（树有但全库 0 篇）、
 *   标签树环、疑似误用分隔符、标签与树的大小写差异；
 * - `auditMocTree`：`index::` 或目录页白名单中指向不存在页面的项、目录树环。
 */

import { collectAncestors, type OutlineListTree, type OutlineTreeCycle } from './outlineListTree';
import { hasSuspectedBadSeparator, toTagKey } from './pageTags';

/** 单条「只带子不带父」的缺父建议。 */
export interface MissingParentIssue {
	/** 展示用文件路径。 */
	filePath: string;
	/** 笔记当前携带的子标签。 */
	childTag: string;
	/** 在 `tag-tree.md` 中声明但该笔记缺失的直接父标签。 */
	missingParents: string[];
}

/** 标签与 `tag-tree.md` 之间的大小写差异。 */
export interface TagCaseMismatch {
	/** 树中登记的标准形态（无树时取首次出现形态）。 */
	canonical: string;
	/** 笔记或树中出现的不同大小写写法。 */
	variant: string;
	/** 来源数量。 */
	count: number;
}

/** 标签体检结果。 */
export interface TagAuditResult {
	/** 在笔记中使用但未登记在 `tag-tree.md` 的标签（按频次降序）。 */
	unregisteredTags: Array<{ tag: string; count: number }>;
	/** 只带子标签但漏带直接父标签的页面列表。 */
	missingParentIssues: MissingParentIssue[];
	/** `tag-tree.md` 已登记但全库有效笔记中出现 0 次的悬空标签。 */
	danglingTreeTags: string[];
	/** `tag-tree.md` 内部检测到的环。 */
	treeCycles: OutlineTreeCycle[];
	/** 疑似误用了顿号/分号/空格等分隔符的标签。 */
	suspectedBadSeparators: Array<{ tag: string; count: number }>;
	/** 大小写不一致的标签变体。 */
	caseMismatches: TagCaseMismatch[];
}

/** 供标签体检消费的最小笔记信息。 */
export interface TagAuditNoteEntry {
	/** 展示路径。 */
	displayPath: string;
	/** 该笔记前言区解析出的标签列表。 */
	tags: readonly string[];
}

/** 目录树体检结果。 */
export interface MocTreeAuditResult {
	/** `index::` 声明了但全库找不到对应实体页面的页名。 */
	missingIndexPage?: string;
	/** 白名单中找不到对应实体页面的目录页名。 */
	missingMocPages: string[];
	/** `moc-tree.md` 内部检测到的环。 */
	treeCycles: OutlineTreeCycle[];
}

/**
 * 执行标签与 `tag-tree.md` 的完整体检。
 *
 * 注意：若用户尚未创建 `tag-tree.md`（`tagTree === undefined`），
 * 不将所有标签误报为「未登记」，仅执行分隔符与大小写一致性检查。
 */
export function auditTags(
	notes: readonly TagAuditNoteEntry[],
	tagTree?: OutlineListTree,
): TagAuditResult {
	const hasTree = tagTree !== undefined && tagTree.allNodes.size > 0;
	const knownKeys = hasTree ? new Set(tagTree.allNodes.keys()) : undefined;

	const usageByKey = new Map<string, { display: string; count: number; variants: Map<string, number> }>();
	const missingParentIssues: MissingParentIssue[] = [];

	for (const note of notes) {
		const noteTagKeys = new Set(note.tags.map(toTagKey));

		for (const rawTag of note.tags) {
			const key = toTagKey(rawTag);
			let bucket = usageByKey.get(key);
			if (!bucket) {
				const canonical = tagTree?.allNodes.get(key) ?? rawTag;
				bucket = { display: canonical, count: 0, variants: new Map() };
				usageByKey.set(key, bucket);
			}
			bucket.count += 1;
			bucket.variants.set(rawTag, (bucket.variants.get(rawTag) ?? 0) + 1);
		}

		// 「只带子不带父」检查仅在存在 tag-tree.md 时有意义。
		// 判定语义：若某子标签的直接父标签中，没有任何一个父（或其祖先）被该笔记携带，
		// 才提示缺父，避免误报多父节点（只需命中一条父链即可）。
		if (hasTree) {
			for (const rawTag of note.tags) {
				const key = toTagKey(rawTag);
				const parents = tagTree.parentsOf.get(key);
				if (!parents || parents.length === 0) {
					continue;
				}
				const ancestors = collectAncestors(tagTree, key);
				let hasAnyAncestor = false;
				for (const anc of ancestors) {
					if (noteTagKeys.has(anc)) {
						hasAnyAncestor = true;
						break;
					}
				}
				if (!hasAnyAncestor) {
					missingParentIssues.push({
						filePath: note.displayPath,
						childTag: tagTree.allNodes.get(key) ?? rawTag,
						missingParents: parents.map((parentKey) => tagTree.allNodes.get(parentKey) ?? parentKey),
					});
				}
			}
		}
	}

	const unregisteredTags: Array<{ tag: string; count: number }> = [];
	const suspectedBadSeparators: Array<{ tag: string; count: number }> = [];
	const caseMismatches: TagCaseMismatch[] = [];

	for (const [key, bucket] of usageByKey.entries()) {
		if (hasTree && !tagTree.allNodes.has(key)) {
			unregisteredTags.push({ tag: bucket.display, count: bucket.count });
		}
		if (hasSuspectedBadSeparator(bucket.display, knownKeys)) {
			suspectedBadSeparators.push({ tag: bucket.display, count: bucket.count });
		}
		for (const [variant, count] of bucket.variants.entries()) {
			if (variant !== bucket.display) {
				caseMismatches.push({ canonical: bucket.display, variant, count });
			}
		}
	}

	// 把树自身内部出现的大小写变体也纳入体检结果。
	if (tagTree) {
		for (const item of tagTree.caseVariants) {
			caseMismatches.push({ canonical: item.canonical, variant: item.variant, count: 0 });
		}
	}

	const danglingTreeTags: string[] = [];
	if (hasTree) {
		for (const [key, display] of tagTree.allNodes.entries()) {
			if (!usageByKey.has(key)) {
				danglingTreeTags.push(display);
			}
		}
	}

	unregisteredTags.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-CN'));
	suspectedBadSeparators.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-CN'));

	return {
		unregisteredTags,
		missingParentIssues,
		danglingTreeTags,
		treeCycles: tagTree?.cycles ?? [],
		suspectedBadSeparators,
		caseMismatches,
	};
}

/**
 * 体检 `moc-tree.md`：核对 `index::` 与白名单中的所有目录页是否真实存在，以及是否存在环。
 *
 * `resolveExists` 由调用方注入（通常基于 `buildPageNameMap`），保持本模块零图谱实现耦合。
 */
export function auditMocTree(
	mocTree: OutlineListTree | undefined,
	resolveExists: (pageName: string) => boolean,
): MocTreeAuditResult {
	if (!mocTree) {
		return { missingMocPages: [], treeCycles: [] };
	}

	let missingIndexPage: string | undefined;
	if (mocTree.explicitIndexPage && !resolveExists(mocTree.explicitIndexPage)) {
		missingIndexPage = mocTree.explicitIndexPage;
	}

	const missingMocPages: string[] = [];
	for (const display of mocTree.allNodes.values()) {
		if (!resolveExists(display)) {
			missingMocPages.push(display);
		}
	}

	return {
		missingIndexPage,
		missingMocPages,
		treeCycles: mocTree.cycles,
	};
}
