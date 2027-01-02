import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import type { TransferService } from '../transfer/transfer.service.js';
import { EventChannel } from './event-channel.js';
import { EventTickets } from './event-tickets.js';
import { EventsGateway } from './events.gateway.js';

describe('EventsGateway', () => {
  const scope = { kind: 'receive', mode: 'standard', id: 'uuid' } as const;
  let expiresAt: number;
  let channel: EventChannel;
  let tickets: EventTickets;
  let events: EventsGateway;
  let client: WebSocket;
  const send = vi.fn();
  const ping = vi.fn();
  const terminate = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    expiresAt = Date.now() + 60_000;
    channel = new EventChannel('receive', 'first', () => expiresAt);
    const access = channel.access(() => true);
    tickets = new EventTickets({
      standard: { runReceive: vi.fn().mockResolvedValue(access) },
    } as unknown as TransferService);
    events = new EventsGateway(tickets);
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
    tickets.onModuleDestroy();
    vi.useRealTimers();
  });

  async function subscribe(sub = 'client') {
    const { ticket } = await tickets.issue(scope, 'Bearer mock');
    events.message(client, { v: 1, type: 'subscribe', sub, ticket });
  }

  it('expires an unused ticket without ending the receive session', async () => {
    events.handleDisconnect(client);
    const { ticket, expiresAt: deadline } = await tickets.issue(scope, 'Bearer mock');
    expect(Date.parse(deadline)).toBe(Date.now() + 30_000);
    vi.advanceTimersByTime(30_000);
    expect(vi.getTimerCount()).toBe(0);

    events.handleConnection(client);
    events.message(client, { v: 1, type: 'subscribe', sub: 'client', ticket });
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'error', code: 'DENIED' });
    await subscribe();
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'subscribed', sub: 'client' });
  });

  it('bounds tickets by the channel deadline and keeps rejected duplicates unused', async () => {
    expiresAt = Date.now() + 2_000;
    await subscribe();
    const { ticket, expiresAt: deadline } = await tickets.issue(scope);
    expect(Date.parse(deadline)).toBe(expiresAt);
    events.message(client, { v: 1, type: 'subscribe', sub: 'client', ticket });
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ code: 'DUPLICATE' });
    events.message(client, { v: 1, type: 'subscribe', sub: 'second', ticket });
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'subscribed', sub: 'second' });
    vi.advanceTimersByTime(2000);
    expect(send.mock.calls.slice(-2).map(([raw]) => JSON.parse(raw))).toEqual(
      ['client', 'second'].map(sub => ({ v: 1, type: 'scope.ended', epoch: 'first', sub, rev: 0 })),
    );
  });

  it('coalesces changes outside publication and ignores unrelated or disconnected clients', async () => {
    await subscribe();
    const other = new EventChannel('receive', 'first', () => expiresAt);
    other.changed();
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(1);
    channel.changed();
    channel.changed();
    expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'receive.changed', rev: 2 });
    channel.changed();
    events.handleDisconnect(client);
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels queued changes on the last unsubscribe and can immediately resubscribe', async () => {
    await subscribe();
    channel.changed();
    events.message(client, { v: 1, type: 'unsubscribe', sub: 'client' });
    await subscribe();
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'subscribed', rev: 1 });
    channel.changed();
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(3);
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ type: 'receive.changed', rev: 2 });
  });

  it('cancels outstanding tickets, heartbeats, expiry and pending changes on shutdown', async () => {
    await subscribe();
    const { ticket } = await tickets.issue(scope);
    channel.changed();
    events.onModuleDestroy();
    tickets.onModuleDestroy();
    expect(tickets.consume(ticket)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(client.listenerCount('pong')).toBe(0);
    expect(terminate).toHaveBeenCalledOnce();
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

  it('shares heartbeat timers and terminates only unresponsive sockets', async () => {
    await subscribe();
    const count = vi.getTimerCount();
    const other = Object.assign(new EventEmitter(), {
      readyState: 1, bufferedAmount: 0, send, ping: vi.fn(), terminate: vi.fn(),
    });
    const socket = other as unknown as WebSocket;
    events.handleConnection(socket);
    const { ticket } = await tickets.issue(scope);
    events.message(socket, { v: 1, type: 'subscribe', sub: 'other', ticket });
    expect(vi.getTimerCount()).toBe(count);
    vi.advanceTimersByTime(25_000);
    expect(vi.getTimerCount()).toBe(count + 1);
    expect(other.ping).toHaveBeenCalledOnce();
    client.emit('pong');
    vi.advanceTimersByTime(10_000);
    expect(other.terminate).toHaveBeenCalledOnce();
    expect(terminate).not.toHaveBeenCalled();
    events.handleDisconnect(socket);
    events.handleDisconnect(client);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('terminates the connection when a change cannot be published', async () => {
    await subscribe();
    send.mockImplementationOnce(() => {
      throw new Error('disconnected');
    });
    channel.changed();
    vi.advanceTimersByTime(1);
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('caps long timers and rechecks a renewed deadline before ending the scope', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      expiresAt = Date.now() + 30 * 86_400_000;
      await subscribe();
      expect(timers).toHaveBeenLastCalledWith(expect.any(Function), 2_147_483_647);
      vi.setSystemTime(expiresAt);
      const expire = timers.mock.lastCall![0] as () => void;
      expiresAt += 60_000;
      expire();
      expect(timers).toHaveBeenLastCalledWith(expire, 60_000);
      expect(send).toHaveBeenCalledOnce();
      vi.setSystemTime(expiresAt);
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
    channel.changed();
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
