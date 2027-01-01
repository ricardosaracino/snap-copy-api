import { EventEmitter } from 'node:events';
import { Subject } from 'rxjs';
import type { WebSocket } from 'ws';
import type { ReceiveService } from '../transfer/receive.service.js';
import { EventsGateway } from './events.gateway.js';

describe('EventsGateway', () => {
  const changes = new Subject<string>();
  const scope = {
    kind: 'receive' as const,
    id: 'uuid',
    epoch: 'first',
    writable: () => scope.expiresAt > Date.now(),
    revision: 0,
    expiresAt: 0,
  };
  let events: EventsGateway;
  let client: WebSocket;
  const send = vi.fn();
  const ping = vi.fn();
  const terminate = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    scope.revision = 0;
    scope.expiresAt = Date.now() + 60_000;
    events = new EventsGateway({ changes, eventScope: () => scope } as unknown as ReceiveService);
    client = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      send,
      ping,
      terminate,
    }) as unknown as WebSocket;
    events.handleConnection(client);
  });

  afterEach(() => {
    events.onModuleDestroy();
    vi.useRealTimers();
  });

  async function subscribe(sub = 'client') {
    const { ticket } = await events.issue('standard', scope.id, 'Bearer mock', scope.kind);
    events.message(client, { v: 1, type: 'subscribe', sub, ticket });
  }

  it('expires an unused ticket without ending the receive session', async () => {
    events.handleDisconnect(client);
    const { ticket, expiresAt } = await events.issue('standard', scope.id, 'Bearer mock', scope.kind);
    expect(Date.parse(expiresAt)).toBe(Date.now() + 30_000);
    vi.advanceTimersByTime(30_000);
    expect(vi.getTimerCount()).toBe(0);

    events.handleConnection(client);
    events.message(client, { v: 1, type: 'subscribe', sub: 'client', ticket });
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'error', code: 'DENIED' });
    await subscribe();
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'subscribed', sub: 'client' });
  });

  it('coalesces changes outside publication and ignores unrelated or disconnected clients', async () => {
    await subscribe();
    scope.revision++;
    changes.next('other');
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(1);
    changes.next(scope.id);
    scope.revision++;
    changes.next(scope.id);
    expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'receive.changed', rev: 2 });
    scope.revision++;
    changes.next(scope.id);
    events.handleDisconnect(client);
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes only its own heartbeat listener and deadline on disconnect', async () => {
    const otherListener = vi.fn();
    client.on('pong', otherListener);
    await subscribe();
    vi.advanceTimersByTime(25_000);
    expect(ping).toHaveBeenCalledOnce();
    events.handleDisconnect(client);
    expect(client.listeners('pong')).toEqual([otherListener]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('terminates the connection when a change cannot be published', async () => {
    await subscribe();
    send.mockImplementationOnce(() => {
      throw new Error('disconnected');
    });
    scope.revision++;
    changes.next(scope.id);
    vi.advanceTimersByTime(1);
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('caps long timers and rechecks a renewed deadline before ending the scope', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      scope.expiresAt = Date.now() + 30 * 86_400_000;
      await subscribe();
      expect(timers).toHaveBeenLastCalledWith(expect.any(Function), 2_147_483_647);
      vi.setSystemTime(scope.expiresAt);
      const expire = timers.mock.lastCall![0] as () => void;
      scope.expiresAt += 60_000;
      expire();
      expect(timers).toHaveBeenLastCalledWith(expire, 60_000);
      expect(send).toHaveBeenCalledOnce();
      vi.setSystemTime(scope.expiresAt);
      expire();
      expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'scope.ended' });
    } finally {
      timers.mockRestore();
    }
  });

  it('shares a fixed deadline across subscribers and releases it with the last listener', async () => {
    await subscribe('first');
    const timers = vi.getTimerCount();
    await subscribe('second');
    expect(vi.getTimerCount()).toBe(timers);
    scope.revision++;
    changes.next(scope.id);
    vi.advanceTimersByTime(1);
    expect(vi.getTimerCount()).toBe(timers);
    events.message(client, { v: 1, type: 'unsubscribe', sub: 'first' });
    expect(vi.getTimerCount()).toBe(timers);
    events.handleDisconnect(client);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('enforces idle and heartbeat deadlines without extending the grant', async () => {
    await subscribe();
    vi.advanceTimersByTime(25_000);
    expect(ping).toHaveBeenCalledOnce();
    client.emit('pong');
    vi.advanceTimersByTime(25_000);
    expect(terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    expect(terminate).toHaveBeenCalledOnce();
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'scope.ended' });
  });

  it('limits subscriptions per client and closes idle sockets', async () => {
    for (let index = 0; index < 9; index++) {
      await subscribe(String(index));
    }
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'error', code: 'CAPACITY' });
    for (let index = 0; index < 8; index++) {
      events.message(client, { v: 1, type: 'unsubscribe', sub: String(index) });
    }
    vi.advanceTimersByTime(5000);
    expect(terminate).toHaveBeenCalledOnce();
  });
});
