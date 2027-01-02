import { Injectable, type OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';
import { groupId } from '../common/storage-name.js';
import { createGrant, grantDigest } from '../common/transfer-access.js';
import { eventKind, transferMode } from '../transfer/transfer-routes.js';
import { TransferService } from '../transfer/transfer.service.js';
import type { EventAccess } from './event-channel.js';

const TICKET_LIFETIME_MS = 30_000;

const MAX_TICKETS = 10_000;

export const ticketScope = z.strictObject({
  kind: eventKind,
  mode: transferMode,
  id: groupId,
});

interface Ticket {
  access: EventAccess;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

@Injectable()
export class EventTickets implements OnModuleDestroy {

  private readonly tickets = new Map<string, Ticket>();

  constructor(private readonly transfers: TransferService) {
  }

  async issue({ mode, id, kind }: z.infer<typeof ticketScope>, authorization?: string) {

    const manager = this.transfers[mode];

    const access =
      kind === 'receive'
        ? await manager.runReceive(id, authorization, (_, receive) => receive)
        : await manager.delivery.eventScope(kind, id, authorization);

    if (this.tickets.size >= MAX_TICKETS) {
      throw new ServiceUnavailableException();
    }

    const { token, digest } = createGrant();

    const expiresAt = Math.min(Date.now() + TICKET_LIFETIME_MS, access.channel.expiresAt());

    const timer = setTimeout(() => this.tickets.delete(digest), expiresAt - Date.now());

    this.tickets.set(digest, { access, expiresAt, timer });

    return { ticket: token, expiresAt: new Date(expiresAt).toISOString() };
  }

  consume(token: string) {

    const digest = grantDigest(token);

    const ticket = this.tickets.get(digest);

    if (!ticket) {
      return undefined;
    }

    this.tickets.delete(digest);

    clearTimeout(ticket.timer);

    return ticket.expiresAt > Date.now() && ticket.access.active() ? ticket.access : undefined;
  }

  onModuleDestroy() {

    this.tickets.forEach(({ timer }) => clearTimeout(timer));
    this.tickets.clear();
  }
}
