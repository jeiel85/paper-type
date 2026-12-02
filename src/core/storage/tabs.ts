/**
 * One writing tab at a time (issue #1, ADR-009).
 *
 * Every tab of the origin opens the same latest note and saves its whole
 * in-memory text, so two writing tabs silently overwrite each other. The first
 * tab holds a Web Lock and writes; later tabs open read-only, follow the
 * writer's saves over a BroadcastChannel, and can ask the writer to hand over.
 * Without Web Locks every tab writes and the save-time conflict check
 * (`saveNote`'s base version) is the only guard.
 */
export const EDIT_LOCK = 'papertype:edit';
const CHANNEL = 'papertype:tabs';

export type Role = 'writer' | 'reader';

export type TabMessage =
  | { type: 'saved'; noteId: string; updatedAt: string }
  | { type: 'takeover'; from: string }
  | { type: 'refused'; to: string };

export type LockManagerLike = {
  request(name: string, options: LockOptions, callback: (lock: Lock | null) => unknown): Promise<unknown>;
};
type ChannelLike = Pick<BroadcastChannel, 'postMessage' | 'addEventListener' | 'removeEventListener'>;

export type TabCoordinatorOptions = {
  locks?: LockManagerLike | null;
  channel?: ChannelLike | null;
  id?: string;
};

const randomId = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

export class TabCoordinator {
  readonly id: string;
  private readonly locks: LockManagerLike | null;
  private readonly channel: ChannelLike | null;
  private releaseLock: (() => void) | null = null;
  private claiming: Promise<Role> | null = null;
  private listeners = new Set<(m: TabMessage) => void>();
  /** Set by the writer UI: saves, stops editing, and says whether it is safe to let go. */
  private handOff: (() => Promise<boolean>) | null = null;

  constructor(options: TabCoordinatorOptions = {}) {
    this.id = options.id ?? randomId();
    this.locks = options.locks === undefined ? defaultLocks() : options.locks;
    this.channel = options.channel === undefined ? defaultChannel() : options.channel;
    this.channel?.addEventListener('message', this.onMessage as EventListener);
  }

  /** False when the browser has no Web Locks: every tab then writes. */
  get coordinated() {
    return this.locks !== null;
  }

  get isWriter() {
    return this.locks === null || this.releaseLock !== null;
  }

  /** Becomes the writer if no other tab is. Safe to call repeatedly (React StrictMode mounts twice). */
  claim(): Promise<Role> {
    if (this.isWriter) return Promise.resolve('writer');
    this.claiming ??= this.acquire({ ifAvailable: true }).then((ok) => {
      this.claiming = null;
      return ok ? 'writer' : 'reader';
    });
    return this.claiming;
  }

  /**
   * Asks the writing tab to save and step down, then becomes the writer.
   * Resolves false when the writer refuses (its text is not saved yet) or does not answer in time.
   */
  async takeOver(timeoutMs = 5000): Promise<boolean> {
    if (this.isWriter) return true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const off = this.subscribe((m) => {
      if (m.type === 'refused' && m.to === this.id) controller.abort();
    });
    this.post({ type: 'takeover', from: this.id });
    try {
      return await this.acquire({ signal: controller.signal });
    } finally {
      clearTimeout(timer);
      off();
    }
  }

  /** Called by the writer UI when another tab asks to take over. */
  setHandOff(handOff: (() => Promise<boolean>) | null) {
    this.handOff = handOff;
  }

  announceSaved(noteId: string, updatedAt: string) {
    this.post({ type: 'saved', noteId, updatedAt });
  }

  subscribe(listener: (m: TabMessage) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  release() {
    this.releaseLock?.();
  }

  private acquire(options: LockOptions): Promise<boolean> {
    const locks = this.locks;
    if (!locks) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      locks
        .request(EDIT_LOCK, options, (lock) => {
          if (!lock) {
            resolve(false);
            return undefined;
          }
          // Hold the lock until release() (or until the tab goes away).
          return new Promise<void>((done) => {
            this.releaseLock = () => {
              this.releaseLock = null;
              done();
            };
            resolve(true);
          });
        })
        .catch(() => resolve(false)); // aborted while waiting, or locks unavailable
    });
  }

  private onMessage = (event: MessageEvent<TabMessage>) => {
    const m = event.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'takeover' && this.releaseLock) void this.answerTakeover(m.from);
    for (const listener of this.listeners) listener(m);
  };

  private async answerTakeover(from: string) {
    // No writer UI yet (still booting): refuse; the other tab can try again.
    const ok = this.handOff ? await this.handOff().catch(() => false) : false;
    if (ok) this.release();
    else this.post({ type: 'refused', to: from });
  }

  private post(m: TabMessage) {
    try {
      this.channel?.postMessage(m);
    } catch {
      // channel closed: nothing to tell
    }
  }
}

function defaultLocks(): LockManagerLike | null {
  return typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : null;
}

function defaultChannel(): ChannelLike | null {
  return typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null;
}

let shared: TabCoordinator | null = null;
/** One coordinator per page: the lock belongs to the tab, not to a component instance. */
export const tabCoordinator = () => (shared ??= new TabCoordinator());
