import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { PostRecord, StoreState } from '../../src/server/domain.js';
import { createDraft, createEmptyState, JsonStore } from '../../src/server/store.js';

function syntheticPost(index: number): PostRecord {
  return {
    id: `post${String(index).padStart(22, '0')}`,
    createAt: 1_700_000_000_000 + index,
    updateAt: 1_700_000_000_000 + index,
    editAt: 0,
    deleteAt: 0,
    isPinned: false,
    userId: 'u'.repeat(26),
    channelId: 'c'.repeat(26),
    rootId: '',
    originalId: '',
    message: `synthetic message ${index} with some ordinary chat text`,
    type: '',
    props: {},
    hashtags: '',
    fileIds: [],
    pendingPostId: '',
    replyCount: 0,
    lastReplyAt: 0,
    metadata: { embeds: [], emojis: [], files: [], has_reactions: false, mentions: [] },
    lifecycleState: 'approved'
  };
}

describe('copy-on-write store drafts', () => {
  it('clones only the fields a write touches and never mutates the previous state', () => {
    const current: StoreState = createEmptyState();
    current.posts.push(syntheticPost(1));
    const { draft, commit } = createDraft(current);
    draft.preferences.push({ id: 'p', userId: 'u', category: 'c', name: 'n', value: 'v', createAt: 1, updateAt: 1 });
    draft.auditSequence += 1;
    const { next, touched } = commit();
    expect([...touched].sort()).toEqual(['auditSequence', 'metrics', 'preferences']);
    expect(next.posts).toBe(current.posts);
    expect(next.users).toBe(current.users);
    expect(next.preferences).not.toBe(current.preferences);
    expect(current.preferences).toHaveLength(0);
    expect(current.auditSequence).toBe(0);
    expect(next.auditSequence).toBe(1);

    const second = createDraft(next);
    const post = second.draft.posts[0];
    if (post === undefined) throw new Error('missing post');
    post.message = 'edited';
    const edited = second.commit().next;
    expect(edited.posts[0]?.message).toBe('edited');
    expect(next.posts[0]?.message).toBe('synthetic message 1 with some ordinary chat text');
  });

  it('copies only the posts a write changes, nested edits included', () => {
    const store = createDraft(createEmptyState());
    for (let index = 0; index < 1_000; index += 1) store.draft.posts.push(syntheticPost(index));
    const base = store.commit().next;
    const { draft, commit } = createDraft(base);
    const post = draft.posts.find((candidate) => candidate.id === syntheticPost(500).id);
    if (post === undefined) throw new Error('missing post');
    post.metadata = { ...post.metadata, has_reactions: true };
    post.fileIds.push('f'.repeat(26));
    post.props.answered = true;
    const { next, touched, entities } = commit();
    expect(touched.has('posts')).toBe(true);
    expect(next.posts[500]).not.toBe(base.posts[500]);
    expect(next.posts[500]).toMatchObject({ fileIds: ['f'.repeat(26)], props: { answered: true }, metadata: { has_reactions: true } });
    expect(base.posts[500]).toMatchObject({ fileIds: [], props: {}, metadata: { has_reactions: false } });
    expect(next.posts.filter((candidate, index) => candidate !== base.posts[index])).toHaveLength(1);
    expect(entities.get('posts')).toMatchObject({ shape: 'elements' });
    expect([...(entities.get('posts')?.changed.values() ?? [])]).toEqual([base.posts[500]]);
    // Nothing a committed state holds is a draft proxy.
    expect(() => structuredClone(next)).not.toThrow();
    expect(JSON.parse(JSON.stringify(next.posts[500]))).toEqual(next.posts[500]);
  });

  it('reports a read-only scan as no change and a failed writer as nothing at all', () => {
    const first = createDraft(createEmptyState());
    first.draft.posts.push(syntheticPost(1), syntheticPost(2));
    const base = first.commit().next;
    const read = createDraft(base);
    expect(read.draft.posts.some((post) => post.message.includes('2'))).toBe(true);
    const unchanged = read.commit();
    expect(unchanged.next.posts).toBe(base.posts);
    expect(unchanged.touched.has('posts')).toBe(false);

    const failing = createDraft(base);
    const post = failing.draft.posts[0];
    if (post === undefined) throw new Error('missing post');
    post.message = 'discarded';
    failing.discard();
    expect(base.posts[0]?.message).toBe(syntheticPost(1).message);
    // A proxy kept after the draft reads the committed value, not the discarded copy.
    expect(post.message).toBe(syntheticPost(1).message);
  });

  it('resolves element proxies that a writer moves, copies or stores in other elements', () => {
    const first = createDraft(createEmptyState());
    first.draft.posts.push(syntheticPost(1), syntheticPost(2), syntheticPost(3));
    const base = first.commit().next;
    const { draft, commit } = createDraft(base);
    const [one, two] = [draft.posts[0], draft.posts[1]];
    if (one === undefined || two === undefined) throw new Error('missing posts');
    two.props = { quoted: one.metadata };
    draft.posts.sort((left, right) => right.createAt - left.createAt);
    draft.posts.push({ ...one, id: 'copy'.padEnd(26, 'x') });
    const { next, entities } = commit();
    expect(next.posts.map((post) => post.id)).toEqual([syntheticPost(3).id, syntheticPost(2).id, syntheticPost(1).id, 'copy'.padEnd(26, 'x')]);
    expect(entities.get('posts')?.shape).toBe('general');
    expect(next.posts[1]?.props).toEqual({ quoted: base.posts[0]?.metadata });
    expect(next.posts[1]?.props.quoted).not.toBe(base.posts[0]?.metadata);
    expect(next.posts[2]).toBe(base.posts[0]);
    expect(() => structuredClone(next)).not.toThrow();
  });

  it('refuses fields that are not part of the state document', () => {
    const { draft } = createDraft(createEmptyState());
    expect(() => {
      (draft as unknown as Record<string, unknown>).notAField = [];
    }).toThrow(TypeError);
  });
});

describe('store write cost with a large history (regression guard)', () => {
  it('keeps writes that do not touch posts independent of 100,000 stored posts', async () => {
    const store = new JsonStore(null);
    await store.initialize();
    await store.write((state) => {
      for (let index = 0; index < 100_000; index += 1) state.posts.push(syntheticPost(index));
    });
    const posts = store.read((state) => state.posts);

    const started = performance.now();
    for (let index = 0; index < 200; index += 1) {
      await store.write((state) => {
        state.auditSequence += 1;
        state.statuses.push({ user_id: `user${index}`, status: 'online', manual: false, last_activity_at: index });
      });
    }
    const elapsed = performance.now() - started;
    // Copying 100k posts for each of these writes took tens of milliseconds apiece; now they share it.
    expect(store.read((state) => state.posts)).toBe(posts);
    expect(elapsed).toBeLessThan(5_000);

    await store.write((state) => {
      state.posts.push(syntheticPost(100_000));
    });
    expect(store.read((state) => state.posts.length)).toBe(100_001);
    expect(posts).toHaveLength(100_000);
  }, 60_000);

  it('keeps a post write cheap with 100,000 stored posts', async () => {
    const store = new JsonStore(null);
    await store.initialize();
    await store.write((state) => {
      for (let index = 0; index < 100_000; index += 1) state.posts.push(syntheticPost(index));
    });
    const durations: number[] = [];
    for (let index = 0; index < 30; index += 1) {
      const started = performance.now();
      await store.write((state) => {
        state.posts.push(syntheticPost(200_000 + index));
        const root = state.posts.find((post) => post.id === syntheticPost(index * 3_000).id);
        if (root !== undefined) root.replyCount += 1;
      });
      durations.push(performance.now() - started);
    }
    durations.sort((left, right) => left - right);
    // Copying the posts array for such a write took about 400 ms; the scan for the root now dominates.
    expect(durations[15]).toBeLessThan(150);
    expect(store.read((state) => state.posts.filter((post) => post.replyCount === 1))).toHaveLength(30);
  }, 120_000);

  it('writes the JSON store compactly', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'chattermost-store-'));
    const file = path.join(dir, 'store.json');
    const store = new JsonStore(file);
    await store.initialize();
    await store.write((state) => {
      for (let index = 0; index < 100; index += 1) state.posts.push(syntheticPost(index));
    });
    await store.close();
    const raw = await readFile(file, 'utf8');
    expect(raw).not.toContain('\n');
    const reopened = new JsonStore(file);
    await reopened.initialize();
    expect(reopened.read((state) => state.posts.length)).toBe(100);
    await reopened.close();
  });
});
