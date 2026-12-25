/**
 * 跨笔记检索共享类型定义（零 `vscode` 依赖）。
 */

import type { MocMembership, MocSkeletonSection } from './mocIndex';
import type { ConceptBridgeStatus } from './noteLinks';
import type { OutlineListTree } from './outlineListTree';
import type { MocTreeAuditResult, TagAuditResult } from './tagLint';

/** `#tagList` 单图谱数据结果。 */
export interface TagListResult {
	graphName: string;
	validNoteCount: number;
	taggedNoteCount: number;
	hasTagTree: boolean;
	hasMocTree: boolean;
	tagTree?: OutlineListTree;
	mocTree?: OutlineListTree;
	tagCounts: Map<string, { display: string; count: number; pageStatus: 'ok' | 'missing' | 'placeholder' }>;
	mocCounts: Map<string, { display: string; validCount: number; isIndex: boolean }>;
	tagAudit?: TagAuditResult;
	mocAudit?: MocTreeAuditResult;
}

/** `#noteFind` 输入参数（core 层面）。 */
export interface NoteFindQuery {
	query?: string;
	tags?: string[];
	tagMode?: 'all' | 'any';
	includeChildren?: boolean;
	relatedTo?: string;
	inMoc?: string;
	maxMocDepth?: number;
	includeContent?: boolean;
	limit?: number;
	hideProperties?: readonly string[];
}

/** 单条检索命中。 */
export interface NoteFindHit {
	path: string;
	pathKey: string;
	pageName: string;
	score: number;
	tags: string[];
	reasons: string[];
	isSameNameTopicPage?: boolean;
	topicPreview?: string;
	isRegisteredMoc?: boolean;
	mocEntryCount?: number;
	unregisteredHighOutlinkCount?: number;
	viaTreeMount?: boolean;
	alsoAtCount?: number;
	missingTerms?: string[];
	isConceptEntry?: boolean;
	conceptRefCount?: number;
	/** 若该命中本身是已建页的概念桥梁，记录其形态与引用数以便渲染标注。 */
	conceptBridgeStatus?: ConceptBridgeStatus;
	conceptBridgeBodyChars?: number;
}

/** 概念桥梁命中提示。 */
export interface ConceptBridgeHint {
	name: string;
	refCount: number;
	samplePages: string[];
	status?: ConceptBridgeStatus;
	bodyCharCount?: number;
}

/** `related` 模式下，当目标页自身是概念桥梁时的头部摘要。 */
export interface ConceptBridgeTargetInfo {
	status: ConceptBridgeStatus;
	refCount: number;
	bodyCharCount: number;
}

/** `#noteFind` 单图谱结构化结果。 */
export interface NoteFindResult {
	mode: 'usage' | 'skeleton' | 'search' | 'related' | 'concept-backlinks' | 'error';
	errorMessage?: string;
	mocName?: string;
	skeleton?: MocSkeletonSection[];
	memberships?: MocMembership[];
	hits: NoteFindHit[];
	/** 未经 `limit` 截取前的总命中数（当总数大于 `hits.length` 时用于显式提示）。 */
	totalHitCount?: number;
	fallbackPartialHits?: NoteFindHit[];
	conceptHints?: ConceptBridgeHint[];
	suggestedTags?: string[];
	budgetHit?: boolean;
	originBodyMatched?: boolean;
	ancestorOnlyExtraCount?: number;
	directRelatedCount?: number;
	/** 当 `relatedTo + inMoc` 直接关联 < 3 条时附带的骨架。 */
	fallbackSkeleton?: MocSkeletonSection[];
	isIsolatedNote?: boolean;
	usedTags?: string[];
	queryTerms?: string[];
	targetLabel?: string;
	/** 当 `relatedTo` 命中的是已建页概念桥梁时，附带其状态与引用数。 */
	conceptBridge?: ConceptBridgeTargetInfo;
}
