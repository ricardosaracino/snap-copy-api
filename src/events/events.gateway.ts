import { type OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import type { Subscription } from 'rxjs';
import { WebSocket } from 'ws';
import { createGrant, grantDigest } from '../common/transfer-access.js';
import { ReceiveService } from '../transfer/receive.service.js';
import { type TransferMode, transferRoutes } from '../transfer/transfer-routes.js';
import type { EventAccess } from '../transfer/transfer-storage.js';
import { type EventFrame, FRAME_EVENT, FRAME_VERSION, MAX_BUFFERED } from './events.adapter.js';

const TICKET_LIFETIME_MS = 30_000;

const HEARTBEAT_INTERVAL_MS = 25_000;

const PONG_TIMEOUT_MS = 10_000;

const SUBSCRIBE_TIMEOUT_MS = 5_000;

const MAX_TICKETS = 10_000;

const MAX_CLIENTS = 10_000;

const MAX_IDLE_CLIENTS = 64;

const MAX_SUBSCRIPTIONS = 8;

const MAX_FRAMES_PER_SECOND = 32;

// Node clamps longer timers to one millisecond. A transfer can live longer than 24 days.
const MAX_DELAY_MS = 2_147_483_647;

interface Ticket {
  scope: EventAccess;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

interface Channel {
  listeners: Set<(ended: boolean) => void>;
  expiry: NodeJS.Timeout;
  pending?: NodeJS.Immediate;
}

type ServerFrame =
  | {
      type: 'subscribed' | `${EventAccess['kind']}.changed` | 'scope.ended';
      sub: string;
      epoch: string;
      rev: number;
    }
  | {
      type: 'error';
      sub?: string;
      code: 'BAD_FRAME' | 'DENIED' | 'DUPLICATE' | 'CAPACITY';
    };

interface Client {
  subscriptions: Map<string, () => void>;
  idle?: NodeJS.Timeout;
  stopHeartbeat: () => void;
  window: number;
  frames: number;
}

function startHeartbeat(socket: WebSocket) {

  let timeout: NodeJS.Timeout | undefined;

  const onPong = () => clearTimeout(timeout);

  socket.on('pong', onPong);

  const interval = setInterval(() => {

    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }

    timeout = setTimeout(() => socket.terminate(), PONG_TIMEOUT_MS);

    socket.ping();
  }, HEARTBEAT_INTERVAL_MS);

  return () => {

    socket.off('pong', onPong);

    clearInterval(interval);

    clearTimeout(timeout);
  };
}

function send(socket: WebSocket, frame: ServerFrame) {

  if (socket.readyState !== WebSocket.OPEN) {
    return;
  }

  if (socket.bufferedAmount > MAX_BUFFERED) {
    socket.terminate();

    return;
  }

  try {

    socket.send(JSON.stringify({ v: FRAME_VERSION, ...frame }), (error) => {

      if (error) {
        socket.terminate();
      }
    });

  } catch {

    // Reconnect to refresh the file list if a change was missed.
    socket.terminate();
  }
}

@WebSocketGateway({ path: transferRoutes.events })
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy {

  private readonly tickets = new Map<string, Ticket>();

  private readonly clients = new Map<WebSocket, Client>();

  private readonly channels = new Map<string, Channel>();

  private readonly changes: Subscription;

  private idle = 0;

  constructor(private readonly receive: ReceiveService) {

    this.changes = receive.changes.subscribe((id) => {

      const channel = this.channels.get(id);

      if (!channel || channel.pending) {
        return;
      }

      // Coalesce committed changes and never send frames inside the transfer operation queue.
      channel.pending = setImmediate(() => {

        channel.pending = undefined;

        channel.listeners.forEach((notify) => notify(false));
      });
    });
  }

  async issue(
    mode: TransferMode,
    id: string,
    authorization: string | undefined,
    kind: EventAccess['kind'],
  ) {

    const scope = await this.receive.eventScope(mode, id, authorization, kind);

    if (this.tickets.size >= MAX_TICKETS) {
      throw new ServiceUnavailableException();
    }

    const { token, digest } = createGrant();

    const expiresAt = Math.min(Date.now() + TICKET_LIFETIME_MS, scope.expiresAt);

    const timer = setTimeout(() => this.tickets.delete(digest), expiresAt - Date.now());

    this.tickets.set(digest, { scope, expiresAt, timer });

    return { ticket: token, expiresAt: new Date(expiresAt).toISOString() };
  }

  private consume(token: string) {

    const digest = grantDigest(token);

    const ticket = this.tickets.get(digest);

    if (ticket) {
      this.tickets.delete(digest);
      clearTimeout(ticket.timer);

      if (ticket.expiresAt > Date.now() && ticket.scope.writable()) {
        return ticket.scope;
      }
    }

    return undefined;
  }

  private waitForSubscription(socket: WebSocket, client: Client) {

    if (this.idle >= MAX_IDLE_CLIENTS) {
      socket.terminate();

      return;
    }

    this.idle++;

    client.idle = setTimeout(() => socket.terminate(), SUBSCRIBE_TIMEOUT_MS);
  }

  private stopWaiting(client: Client) {

    if (client.idle) {
      clearTimeout(client.idle);
      client.idle = undefined;
      this.idle--;
    }
  }

  handleConnection(socket: WebSocket) {

    if (this.clients.size >= MAX_CLIENTS) {
      socket.terminate();

      return;
    }

    const client: Client = {
      subscriptions: new Map(),
      window: Date.now(),
      frames: 0,
      stopHeartbeat: startHeartbeat(socket),
    };

    this.clients.set(socket, client);

    this.waitForSubscription(socket, client);
  }

  handleDisconnect(socket: WebSocket) {

    const client = this.clients.get(socket);

    if (client) {
      this.clients.delete(socket);
      client.stopHeartbeat();
      this.stopWaiting(client);
      client.subscriptions.forEach((remove) => remove());
    }
  }

  @SubscribeMessage(FRAME_EVENT)
  message(@ConnectedSocket() socket: WebSocket, @MessageBody() frame: EventFrame | null) {

    const client = this.clients.get(socket);

    if (!client) {
      return;
    }

    const now = Date.now();

    if (now - client.window >= 1000) {
      client.window = now;
      client.frames = 0;
    }

    if (++client.frames > MAX_FRAMES_PER_SECOND) {
      socket.terminate();

      return;
    }

    if (!frame) {
      return send(socket, { type: 'error', code: 'BAD_FRAME' });
    }

    const { sub } = frame;

    const { subscriptions } = client;

    if (frame.type === 'unsubscribe') {
      subscriptions.get(sub)?.();
    } else if (subscriptions.has(sub)) {
      send(socket, { type: 'error', code: 'DUPLICATE', sub });
    } else if (subscriptions.size >= MAX_SUBSCRIPTIONS) {
      send(socket, { type: 'error', code: 'CAPACITY', sub });
    } else {
      const scope = this.consume(frame.ticket);

      if (!scope) {
        return send(socket, { type: 'error', code: 'DENIED', sub });
      }

      this.listen(socket, client, sub, scope);
    }
  }

  private channel(scope: EventAccess) {

    const existing = this.channels.get(scope.id);

    if (existing) {
      return existing;
    }

    // Recheck the deadline after a sender renewal.
    const listeners: Channel['listeners'] = new Set();

    const schedule = () => setTimeout(expire, Math.min(scope.expiresAt - Date.now(), MAX_DELAY_MS));

    function expire() {

      if (scope.expiresAt > Date.now()) {
        channel.expiry = schedule();
      } else {
        listeners.forEach((notify) => notify(true));
      }
    }

    const channel: Channel = { listeners, expiry: schedule() };

    this.channels.set(scope.id, channel);

    return channel;
  }

  private listen(socket: WebSocket, client: Client, sub: string, scope: EventAccess) {

    this.stopWaiting(client);

    const channel = this.channel(scope);

    const { epoch } = scope;

    let rev = scope.revision;

    const remove = () => {

      channel.listeners.delete(notify);

      if (!channel.listeners.size) {
        clearTimeout(channel.expiry);

        if (channel.pending) {
          clearImmediate(channel.pending);
        }

        this.channels.delete(scope.id);
      }

      client.subscriptions.delete(sub);

      if (!client.subscriptions.size && this.clients.has(socket)) {
        this.waitForSubscription(socket, client);
      }
    };

    const notify = (ended: boolean) => {

      if (ended || !scope.writable()) {
        send(socket, { type: 'scope.ended', sub, epoch, rev: scope.revision });
        remove();

        return;
      }

      if (scope.revision > rev) {
        rev = scope.revision;
        send(socket, { type: `${scope.kind}.changed`, sub, epoch, rev });
      }
    };

    client.subscriptions.set(sub, remove);

    channel.listeners.add(notify);

    send(socket, { type: 'subscribed', sub, epoch, rev });
  }

  onModuleDestroy() {

    this.changes.unsubscribe();

    this.tickets.forEach((ticket) => clearTimeout(ticket.timer));
    this.tickets.clear();

    this.clients.forEach((_, socket) => {

      this.handleDisconnect(socket);

      socket.terminate();
    });
  }
}
