import type { EventKind } from '../transfer/transfer-routes.js';

// Node clamps longer waits to one millisecond.
const MAX_DELAY_MS = 2_147_483_647;

// Listeners share a revision and deadline. Authorization is checked for each ticket.
export interface EventAccess {
  readonly channel: EventChannel;

  active(): boolean;
}

export class EventChannel {

  private readonly listeners = new Set<() => void>();

  private pending?: NodeJS.Immediate;

  private expiry?: NodeJS.Timeout;

  revision = 0;

  constructor(
    readonly kind: EventKind,
    readonly epoch: string,
    readonly expiresAt: () => number,
  ) {
  }

  access(allowed: () => boolean): EventAccess {

    return { channel: this, active: () => Date.now() < this.expiresAt() && allowed() };
  }

  changed() {

    this.revision++;

    if (this.listeners.size && !this.pending) {
      // Publish the latest committed revision outside the transfer queue.
      this.pending = setImmediate(() => {

        this.pending = undefined;
        this.notify();
      });
    }
  }

  private notify() {

    this.listeners.forEach((listener) => listener());
  }

  private scheduleExpiry() {

    const delay = this.expiresAt() - Date.now();

    this.expiry = setTimeout(this.expire, Math.min(delay, MAX_DELAY_MS));
  }

  private readonly expire = () => {

    // A sender may have renewed the transfer since this wake-up was scheduled.
    if (this.expiresAt() > Date.now()) {
      this.scheduleExpiry();
    } else {
      this.notify();
    }
  };

  subscribe(listener: () => void) {

    this.listeners.add(listener);

    if (this.listeners.size === 1) {
      this.scheduleExpiry();
    }

    return () => {

      this.listeners.delete(listener);

      if (!this.listeners.size) {
        clearTimeout(this.expiry);
        this.expiry = undefined;
        clearImmediate(this.pending);
        this.pending = undefined;
      }
    };
  }
}
