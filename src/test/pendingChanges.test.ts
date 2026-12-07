/**
 * 重建期间的变更队列。
 *
 * 这段逻辑决定「重建期间保存的文件」最终以哪个版本进索引，
 * 判错的后果是索引内容与磁盘不一致，但不会抛异常——必须显式测。
 */

import { describe, expect, it } from 'vitest';

import { PendingChangeQueue } from '../core/pendingChanges';

describe('PendingChangeQueue', () => {
	it('同一路径只保留最后一次变更，中间态被丢弃', () => {
		const queue = new PendingChangeQueue();
		queue.set('a.md', { kind: 'update', content: '第一版' });
		queue.set('a.md', { kind: 'update', content: '第二版' });

		expect(queue.size).toBe(1);
		expect(queue.drain()).toEqual([['a.md', { kind: 'update', content: '第二版' }]]);
	});

	it('删除排在更新之前，保证先删后建能落到正确结果', () => {
		const queue = new PendingChangeQueue();
		queue.set('b-update.md', { kind: 'update' });
		queue.set('a-delete.md', { kind: 'delete' });

		const kinds = queue.drain().map(([, change]) => change.kind);
		expect(kinds).toEqual(['delete', 'update']);
	});

	it('取出后清空，重复 drain 不会重复应用', () => {
		const queue = new PendingChangeQueue();
		queue.set('a.md', { kind: 'update', content: 'x' });

		expect(queue.drain()).toHaveLength(1);
		expect(queue.drain()).toEqual([]);
		expect(queue.size).toBe(0);
	});

	it('同类型变更按路径排序，保证两次重建顺序稳定', () => {
		const queue = new PendingChangeQueue();
		queue.set('c.md', { kind: 'update' });
		queue.set('a.md', { kind: 'update' });
		queue.set('b.md', { kind: 'update' });

		expect(queue.drain().map(([filePath]) => filePath)).toEqual(['a.md', 'b.md', 'c.md']);
	});

	it('clear 丢弃全部排队变更', () => {
		const queue = new PendingChangeQueue();
		queue.set('a.md', { kind: 'update' });
		queue.clear();

		expect(queue.size).toBe(0);
		expect(queue.drain()).toEqual([]);
	});
});
