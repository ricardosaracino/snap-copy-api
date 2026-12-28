import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Subject } from 'rxjs';
import type { TransferMode } from './transfer-routes.js';
import type { ReceiveAccess, Transfer } from './transfer-storage.js';
import { TransferService } from './transfer.service.js';

const RECEIVE_LIFETIME = 10 * 60_000;

function readable(transfer: Transfer) {

  return transfer.count > 0 && transfer.manifestReservation === 0;
}

function timing(access: ReceiveAccess) {

  return {
    expiresAt: new Date(access.expiresAt).toISOString(),
    serverTime: new Date(Date.now()).toISOString(),
  };
}

@Injectable()
export class ReceiveService {

  readonly changes = new Subject<string>();

  private readonly epoch = randomUUID();

  constructor(private readonly transfers: TransferService) {
  }

  async create(mode: TransferMode) {

    const uuid = randomUUID();

    const lifetime = Math.min(RECEIVE_LIFETIME, this.transfers.limits.retention);

    let closed = false;

    // Only the transfer owns this state. Renewing the files never extends QR access.
    const access: ReceiveAccess = {
      id: uuid,
      epoch: this.epoch,
      expiresAt: Date.now() + lifetime,
      revision: 0,
      writable: () => !closed && Date.now() < access.expiresAt,
      changed: () => {

        access.revision++;

        this.changes.next(uuid);
      },
      close: () => {

        if (!closed) {
          closed = true;
          access.changed();
        }
      },
    };

    const { writeToken } = await this.transfers[mode].create(uuid, access);

    return { uuid, writeToken, ...timing(access) };
  }

  status(mode: TransferMode, uuid: string, authorization?: string) {

    return this.transfers[mode].runReceive(uuid, authorization, (transfer, access) => ({
      readable: readable(transfer),
      ...timing(access),
    }));
  }

  eventScope(mode: TransferMode, uuid: string, authorization?: string) {

    return this.transfers[mode].runReceive(uuid, authorization, (_, access) => access);
  }

  stop(mode: TransferMode, uuid: string, authorization?: string) {

    const manager = this.transfers[mode];

    return manager.runReceive(uuid, authorization, async (transfer, access) => {

      access.close();

      if (!transfer.count && !transfer.pending.size) {
        await manager.storage.remove(access.id, transfer);
      }

      return { readable: readable(transfer) };
    });
  }
}
