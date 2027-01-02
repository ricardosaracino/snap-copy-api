import type { OnModuleDestroy } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { WebSocket } from 'ws';
import { type EventKind, transferRoutes } from '../transfer/transfer-routes.js';
import type { EventAccess } from './event-channel.js';
import { EventTickets } from './event-tickets.js';
import { type EventFrame, FRAME_EVENT, FRAME_VERSION, MAX_BUFFERED } from './events.adapter.js';

const HEARTBEAT_INTERVAL_MS = 25_000;

const PONG_TIMEOUT_MS = 10_000;

const SUBSCRIBE_TIMEOUT_MS = 5_000;

const MAX_CLIENTS = 10_000;

const MAX_IDLE_CLIENTS = 64;

const MAX_SUBSCRIPTIONS = 8;

const MAX_FRAMES_PER_SECOND = 32;

type ServerFrame =
  | {
      type: 'subscribed' | `${EventKind}.changed` | 'scope.ended';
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
  awaitingPong: boolean;
  onPong: () => void;
  window: number;
  frames: number;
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

  private readonly clients = new Map<WebSocket, Client>();

  private idle = 0;

  private heartbeat?: NodeJS.Timeout;

  private pongDeadline?: NodeJS.Timeout;

  // One pair of timers serves all sockets, including multiplexed subscriptions.
  private readonly ping = () => {

    this.clients.forEach((client, socket) => {

      if (socket.readyState === WebSocket.OPEN) {
        client.awaitingPong = true;
        socket.ping();
      }
    });

    this.pongDeadline = setTimeout(() => {

      this.clients.forEach((client, socket) => {

        if (client.awaitingPong) {
          socket.terminate();
        }
      });
    }, PONG_TIMEOUT_MS);
  };

  constructor(private readonly tickets: EventTickets) {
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
      awaitingPong: false,
      onPong: () => {

        client.awaitingPong = false;
      },
    };

    socket.on('pong', client.onPong);

    this.clients.set(socket, client);

    if (this.clients.size === 1) {
      this.heartbeat = setInterval(this.ping, HEARTBEAT_INTERVAL_MS);
    }

    this.waitForSubscription(socket, client);
  }

  handleDisconnect(socket: WebSocket) {

    const client = this.clients.get(socket);

    if (client) {
      this.clients.delete(socket);
      socket.off('pong', client.onPong);

      if (!this.clients.size) {
        clearInterval(this.heartbeat);
        clearTimeout(this.pongDeadline);
      }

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
      this.unsubscribe(socket, client, sub);
    } else if (subscriptions.has(sub)) {
      send(socket, { type: 'error', code: 'DUPLICATE', sub });
    } else if (subscriptions.size >= MAX_SUBSCRIPTIONS) {
      send(socket, { type: 'error', code: 'CAPACITY', sub });
    } else {
      const access = this.tickets.consume(frame.ticket);

      if (!access) {
        return send(socket, { type: 'error', code: 'DENIED', sub });
      }

      this.subscribe(socket, client, sub, access);
    }
  }

  private subscribe(socket: WebSocket, client: Client, sub: string, access: EventAccess) {

    this.stopWaiting(client);

    const { channel } = access;

    const { epoch, kind } = channel;

    let rev = channel.revision;

    const detach = channel.subscribe(() => {

      if (!access.active()) {
        send(socket, { type: 'scope.ended', sub, epoch, rev: channel.revision });
        this.unsubscribe(socket, client, sub);
      } else if (channel.revision > rev) {
        rev = channel.revision;
        send(socket, { type: `${kind}.changed`, sub, epoch, rev });
      }
    });

    client.subscriptions.set(sub, detach);

    send(socket, { type: 'subscribed', sub, epoch, rev });
  }

  private unsubscribe(socket: WebSocket, client: Client, sub: string) {

    const detach = client.subscriptions.get(sub);

    if (!detach) {
      return;
    }

    detach();

    client.subscriptions.delete(sub);

    if (!client.subscriptions.size) {
      this.waitForSubscription(socket, client);
    }
  }

  onModuleDestroy() {

    this.clients.forEach((_, socket) => {

      this.handleDisconnect(socket);

      socket.terminate();
    });
  }
}
