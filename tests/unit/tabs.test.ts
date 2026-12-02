import { describe, expect, it } from 'vitest';
import { TabCoordinator, type LockManagerLike, type TabMessage } from '../../src/core/storage/tabs';

/** Exclusive-only Web Locks: enough of the spec for one lock name. */
class FakeLocks implements LockManagerLike {
  private held = false;
  private queue: (() => void)[] = [];

  request(_name: string, options: LockOptions, callback: (lock: Lock | null) => unknown): Promise<unknown> {
    if (options.ifAvailable && this.held) return Promise.resolve(callback(null));
    return new Promise((resolve, reject) => {
      const grant = () => {
        this.held = true;
        Promise.resolve(callback({ name: _name, mode: 'exclusive' } as Lock)).then(
          (value) => {
            this.held = false;
            this.queue.shift()?.();
            resolve(value);
          },
          reject,
        );
      };
      if (!this.held) return grant();
      const waiting = () => grant();
      this.queue.push(waiting);
      options.signal?.addEventListener('abort', () => {
        const i = this.queue.indexOf(waiting);
        if (i >= 0) this.queue.splice(i, 1);
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  }
}

/** BroadcastChannel semantics: delivered to every other member, asynchronously. */
class FakeHub {
  members = new Set<FakeChannel>();
  channel() {
    const c = new FakeChannel(this);
    this.members.add(c);
    return c;
  }
}
class FakeChannel {
  private listeners = new Set<EventListener>();
  constructor(private hub: FakeHub) {}
  postMessage(data: TabMessage) {
    for (const member of this.hub.members) {
      if (member === this) continue;
      queueMicrotask(() => member.listeners.forEach((l) => l(new MessageEvent('message', { data }))));
    }
  }
  addEventListener(_type: string, listener: EventListener) {
    this.listeners.add(listener);
  }
  removeEventListener(_type: string, listener: EventListener) {
    this.listeners.delete(listener);
  }
}

function setup() {
  const locks = new FakeLocks();
  const hub = new FakeHub();
  const tab = (id: string) => new TabCoordinator({ locks, channel: hub.channel(), id });
  return { tab };
}

describe('TabCoordinator (issue #1)', () => {
  it('lets only the first tab write', async () => {
    const { tab } = setup();
    const a = tab('a');
    const b = tab('b');
    expect(await a.claim()).toBe('writer');
    expect(await b.claim()).toBe('reader');
    expect(a.isWriter).toBe(true);
    expect(b.isWriter).toBe(false);
  });

  it('returns the same answer to concurrent claims (StrictMode double mount)', async () => {
    const { tab } = setup();
    const a = tab('a');
    const [first, second] = await Promise.all([a.claim(), a.claim()]);
    expect([first, second]).toEqual(['writer', 'writer']);
  });

  it('hands over only after the writer has saved', async () => {
    const { tab } = setup();
    const a = tab('a');
    const b = tab('b');
    await a.claim();
    await b.claim();
    const steps: string[] = [];
    a.setHandOff(async () => {
      steps.push('writer saved');
      return true;
    });
    const ok = await b.takeOver(1000);
    steps.push('reader took over');
    expect(ok).toBe(true);
    expect(steps).toEqual(['writer saved', 'reader took over']);
    expect(a.isWriter).toBe(false);
    expect(b.isWriter).toBe(true);
  });

  it('keeps the writer when it cannot save, and tells the reader', async () => {
    const { tab } = setup();
    const a = tab('a');
    const b = tab('b');
    await a.claim();
    await b.claim();
    a.setHandOff(async () => false);
    expect(await b.takeOver(1000)).toBe(false);
    expect(a.isWriter).toBe(true);
    expect(b.isWriter).toBe(false);
  });

  it('refuses while the writer UI is not ready', async () => {
    const { tab } = setup();
    const a = tab('a');
    const b = tab('b');
    await a.claim();
    await b.claim();
    expect(await b.takeOver(1000)).toBe(false);
    expect(a.isWriter).toBe(true);
  });

  it('takes over immediately when the writer tab is gone', async () => {
    const { tab } = setup();
    const a = tab('a');
    const b = tab('b');
    await a.claim();
    await b.claim();
    a.release(); // the browser releases a closed tab's locks
    expect(await b.takeOver(1000)).toBe(true);
  });

  it('gives up after the timeout when nobody answers', async () => {
    const locks = new FakeLocks();
    const hub = new FakeHub();
    const a = new TabCoordinator({ locks, channel: null, id: 'a' }); // e.g. no BroadcastChannel
    const b = new TabCoordinator({ locks, channel: hub.channel(), id: 'b' });
    await a.claim();
    expect(await b.takeOver(50)).toBe(false);
    expect(a.isWriter).toBe(true);
  });

  it('tells readers about saves', async () => {
    const { tab } = setup();
    const a = tab('a');
    const b = tab('b');
    const seen: TabMessage[] = [];
    b.subscribe((m) => seen.push(m));
    a.announceSaved('note-1', '2026-12-03T00:00:00.000Z');
    await Promise.resolve();
    expect(seen).toEqual([{ type: 'saved', noteId: 'note-1', updatedAt: '2026-12-03T00:00:00.000Z' }]);
  });

  it('lets every tab write when Web Locks are missing', async () => {
    const a = new TabCoordinator({ locks: null, channel: null, id: 'a' });
    const b = new TabCoordinator({ locks: null, channel: null, id: 'b' });
    expect(await a.claim()).toBe('writer');
    expect(await b.claim()).toBe('writer');
    expect(a.coordinated).toBe(false);
  });
});
