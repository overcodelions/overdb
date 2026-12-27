import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buffersFor } from '@shared/buffers';

const invoke = vi.fn(async () => undefined);
vi.stubGlobal('window', { overdb: { invoke, onMainEvent: () => () => {} } });

const { useStore } = await import('./store');
const st = () => useStore.getState();
const texts = () => buffersFor('c', st().buffers).map((k) => st().buffers[k]);
const front = () => st().buffers[st().activeBuffer.c];

beforeEach(() => {
  invoke.mockClear();
  useStore.setState({
    buffers: { c: 'select 0', 'c::1': 'select 1', 'c::2': 'select 2', 'c::3': 'select 3', other: 'select 9' },
    activeBuffer: { c: 'c::2' },
    bufferSchema: { 'c::1': 'acme' },
    activeSchema: { c: 'acme' },
    closedBuffers: [],
    confirm: null,
  });
});

describe('closing query tabs', () => {
  it('asks once, then closes everything to the left, first tab included', () => {
    st().closeBufferAsking('c', 'c::2', 'left');
    expect(texts()).toHaveLength(4);
    expect(st().confirm?.title).toBe('Close 2 tabs?');
    st().confirm!.onConfirm();
    expect(texts()).toEqual(['select 2', 'select 3']);
    expect(front()).toBe('select 2');
    expect(st().buffers.other).toBe('select 9');
  });

  it('reopens them newest first, each in its old place with its schema', () => {
    st().closeBuffers('c', ['c', 'c::1']);
    st().reopenBuffer('c');
    expect(texts()).toEqual(['select 1', 'select 2', 'select 3']);
    expect(front()).toBe('select 1');
    expect(st().bufferSchema['c::1']).toBe('acme');
    st().reopenBuffer('c');
    expect(texts()).toEqual(['select 0', 'select 1', 'select 2', 'select 3']);
    expect(st().closedBuffers).toEqual([]);
  });

  it('leaves a blank tab under a new key after closing all, and reopening replaces it', () => {
    const before = buffersFor('c', st().buffers);
    st().closeBuffers('c', before);
    expect(texts()).toEqual(['']);
    expect(before).not.toContain(st().activeBuffer.c);
    for (let i = 0; i < 4; i++) st().reopenBuffer('c');
    expect(texts()).toEqual(['select 0', 'select 1', 'select 2', 'select 3']);
  });

  it('does not overwrite a tab opened since under the same key', () => {
    st().closeBuffers('c', ['c::3']);
    const key = st().newBuffer('c');
    st().setBuffer(key, 'select new');
    st().reopenBuffer('c');
    expect(texts()).toEqual(['select 0', 'select 1', 'select 2', 'select new', 'select 3']);
  });

  it('stays on the tab in front when another closes', () => {
    st().closeBuffers('c', ['c::3']);
    expect(front()).toBe('select 2');
  });

  it('only reopens tabs from the connection asked about', () => {
    st().closeBuffers('c', ['c::3']);
    st().reopenBuffer('other');
    expect(st().closedBuffers).toHaveLength(1);
  });
});
