import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { merge, Subject } from 'rxjs';
import type { TransferMode } from './transfer-routes.js';
import {
  canRemoveTransfer,
  type EventAccess,
  type ReceiveAccess,
  type Transfer,
} from './transfer-storage.js';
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

  private readonly receiveChanges = new Subject<string>();

  readonly changes;

  private readonly epoch = randomUUID();

  constructor(private readonly transfers: TransferService) {

    this.changes = merge(
      this.receiveChanges,
      transfers.standard.delivery.changes,
      transfers.secure.delivery.changes,
    );
  }

  async create(mode: TransferMode) {

    const uuid = randomUUID();

    const lifetime = Math.min(RECEIVE_LIFETIME, this.transfers.limits.retention);

    let closed = false;

    // Only the transfer owns this state. Renewing the files never extends QR access.
    const access: ReceiveAccess = {
      kind: 'receive',
      id: uuid,
      epoch: this.epoch,
      expiresAt: Date.now() + lifetime,
      revision: 0,
      writable: () => !closed && Date.now() < access.expiresAt,
      changed: () => {

        access.revision++;

        this.receiveChanges.next(uuid);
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

  eventScope(
    mode: TransferMode,
    uuid: string,
    authorization: string | undefined,
    kind: EventAccess['kind'],
  ) {

    if (kind !== 'receive') {
      return this.transfers[mode].delivery.eventScope(kind, uuid, authorization);
    }

    return this.transfers[mode].runReceive(uuid, authorization, (_, access) => access);
  }

  stop(mode: TransferMode, uuid: string, authorization?: string) {

    const manager = this.transfers[mode];

    return manager.runReceive(uuid, authorization, async (transfer, access) => {

      access.close();

      if (canRemoveTransfer(transfer)) {
        await manager.storage.remove(transfer);
      }

      return { readable: readable(transfer) };
    });
  }
}
