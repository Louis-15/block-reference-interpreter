/**
 * 多图谱文件路径路由纯逻辑（零 `vscode` 依赖）。
 *
 * 把 `GraphRegistry.resolveFile` 的决策分支抽成纯函数，原因有两个：
 * 1. 让 `graphRegistry.ts` 保持在 400 行以内，专注生命周期与事件编排；
 * 2. 让指定 `graphRoot` 限定、绝对路径归属、跨库唯一命中、同名冲突、
 *    未找到与防路径穿越等所有路由规则都可以在 plain Node 下直接单测。
 */

import * as path from 'node:path';

import { t } from './i18n';
import {
	buildGraphDisplayNameMap,
	findOwningGraphRoot,
	formatMultiGraphDisplayPath,
	isPathWithinRoot,
	normalizeGraphKey,
	resolveRelativeFileAcrossGraphs,
} from './multiGraph';

/** 路由决策所需的最小图谱元信息（无需暴露 `GraphIndex` / `IndexService`）。 */
export interface GraphRouteEntry {
	root: string;
	name?: string;
}

/** 统一文件路径路由结果。 */
export type RouteFileResult =
	| {
			kind: 'ok';
			absolutePath: string;
			graphRoot: string | undefined;
			displayPath: string;
	  }
	| {
			kind: 'ambiguous';
			message: string;
			candidates: Array<{ graphRoot: string; absolutePath: string }>;
	  }
	| {
			kind: 'not-found';
			message: string;
	  };

/** 去掉路径外层引号与首尾空白。 */
export function cleanRawPath(input: string): string {
	return input.trim().replace(/^["']+|["']+$/g, '');
}

/** 按根目录路径、唯一展示名或唯一目录名解析目标图谱。 */
export function findGraphEntryBySelector<T extends GraphRouteEntry>(
	selector: string,
	entries: readonly T[],
	platform: NodeJS.Platform = process.platform,
): T | undefined {
	const cleaned = cleanRawPath(selector);
	if (!cleaned) {
		return undefined;
	}
	const key = normalizeGraphKey(cleaned, platform);
	const exact = entries.find((entry) => normalizeGraphKey(entry.root, platform) === key);
	if (exact) {
		return exact;
	}

	const pathApi = platform === 'win32' ? path.win32 : path.posix;
	const lower = cleaned.toLowerCase();
	const nameMap = buildGraphDisplayNameMap(
		entries.map((entry) => entry.root),
		platform,
	);
	const byName = entries.filter((entry) => {
		const computed = nameMap.get(normalizeGraphKey(entry.root, platform)) ?? '';
		const base = pathApi.basename(entry.root);
		return (
			(entry.name?.toLowerCase() === lower) ||
			computed.toLowerCase() === lower ||
			base.toLowerCase() === lower
		);
	});
	return byName.length === 1 ? byName[0] : undefined;
}

/**
 * 统一解析工具传入的 `filePath`（与可选 `graphRoot`）。
 *
 * 路由规则：
 * 1. 显式传入 `graphRoot`：先校验图谱是否存在，再把路径严格限定在该图谱内（防越界穿越）；
 * 2. 绝对路径：按最深前缀匹配所属图谱；
 * 3. 无任何已加载图谱：回退到 `fallbackFolder`（通常是工作区首个文件夹）；
 * 4. 相对路径：跨全部已加载图谱解析，区分唯一命中、同名冲突（不猜测）与未找到。
 */
export function routeGraphFile(options: {
	rawFilePath: string;
	requestedGraphRoot?: string;
	roots: readonly string[];
	exists: (absolutePath: string) => boolean;
	fallbackFolder?: string;
	platform?: NodeJS.Platform;
}): RouteFileResult {
	const platform = options.platform ?? process.platform;
	const pathApi = platform === 'win32' ? path.win32 : path.posix;
	const filePath = cleanRawPath(options.rawFilePath);
	const { roots, exists } = options;
	const rootListText = roots.length > 0 ? roots.join('\n  - ') : t('(not detected)');
	const formatDisplay = (abs: string, ownerRoot?: string): string =>
		ownerRoot
			? formatMultiGraphDisplayPath(abs, ownerRoot, roots.length > 1, roots, platform)
			: abs.replace(/\\/g, '/');

	// 分支 1：调用方显式指定了 graphRoot。
	if (options.requestedGraphRoot && cleanRawPath(options.requestedGraphRoot).length > 0) {
		const requested = cleanRawPath(options.requestedGraphRoot);
		const scoped = findGraphEntryBySelector(
			requested,
			roots.map((root) => ({ root })),
			platform,
		);
		if (!scoped) {
			return {
				kind: 'not-found',
				message: t(
					'Graph root "{0}" is not loaded. Currently indexed graph roots:\n  - {1}',
					requested,
					rootListText,
				),
			};
		}
		const candidate = pathApi.isAbsolute(filePath)
			? pathApi.normalize(filePath)
			: pathApi.resolve(scoped.root, filePath);
		if (!isPathWithinRoot(candidate, scoped.root, platform)) {
			return {
				kind: 'not-found',
				message: t(
					'Path "{0}" is outside the specified graph root "{1}".',
					filePath,
					scoped.root,
				),
			};
		}
		if (!exists(candidate)) {
			return {
				kind: 'not-found',
				message: t(
					'Cannot read file: {0}\nCheck that the path is correct. Currently indexed graph roots:\n  - {1}',
					candidate,
					rootListText,
				),
			};
		}
		return {
			kind: 'ok',
			absolutePath: candidate,
			graphRoot: scoped.root,
			displayPath: formatDisplay(candidate, scoped.root),
		};
	}

	// 分支 2：绝对路径，直接按最深前缀归属图谱。
	if (pathApi.isAbsolute(filePath)) {
		const normalized = pathApi.normalize(filePath);
		const owner = findOwningGraphRoot(normalized, roots, platform);
		if (!exists(normalized)) {
			return {
				kind: 'not-found',
				message: t(
					'Cannot read file: {0}\nCheck that the path is correct. Currently indexed graph roots:\n  - {1}',
					normalized,
					rootListText,
				),
			};
		}
		return {
			kind: 'ok',
			absolutePath: normalized,
			graphRoot: owner,
			displayPath: formatDisplay(normalized, owner),
		};
	}

	// 分支 3：无任何已加载图谱时，回退到工作区第一个文件夹。
	if (roots.length === 0) {
		const candidate = options.fallbackFolder
			? pathApi.normalize(pathApi.join(options.fallbackFolder, filePath))
			: pathApi.normalize(filePath);
		if (!exists(candidate)) {
			return {
				kind: 'not-found',
				message: t(
					'Cannot read file: {0}\nCheck that the path is correct. The graph root is: {1}',
					candidate,
					t('(not detected)'),
				),
			};
		}
		return {
			kind: 'ok',
			absolutePath: candidate,
			graphRoot: undefined,
			displayPath: candidate.replace(/\\/g, '/'),
		};
	}

	// 分支 4：相对路径跨已加载图谱解析（防穿越 + 同名冲突检测）。
	const resolved = resolveRelativeFileAcrossGraphs(filePath, roots, exists, platform);
	if (resolved.kind === 'unique') {
		return {
			kind: 'ok',
			absolutePath: resolved.absolutePath,
			graphRoot: resolved.graphRoot,
			displayPath: formatDisplay(resolved.absolutePath, resolved.graphRoot),
		};
	}
	if (resolved.kind === 'ambiguous') {
		const candidateLines = resolved.candidates
			.map((item) => `  - ${item.absolutePath} (graphRoot: ${item.graphRoot})`)
			.join('\n');
		return {
			kind: 'ambiguous',
			candidates: resolved.candidates,
			message: t(
				'Relative path "{0}" matches files in multiple graphs. Pass an absolute path or specify graphRoot to disambiguate:\n{1}',
				filePath,
				candidateLines,
			),
		};
	}

	return {
		kind: 'not-found',
		message: t(
			'Cannot find "{0}" in any indexed graph. Check the path or pass an absolute path. Currently indexed graph roots:\n  - {1}',
			filePath,
			rootListText,
		),
	};
}
