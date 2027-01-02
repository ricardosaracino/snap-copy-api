import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createGrant } from '../common/transfer-access.js';
import { EventChannel } from '../events/event-channel.js';
import type { TransferMode } from './transfer-routes.js';
import { canRemoveTransfer, type ReceiveAccess, type Transfer } from './transfer-storage.js';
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

  private readonly epoch = randomUUID();

  constructor(private readonly transfers: TransferService) {
  }

  async create(mode: TransferMode) {

    const uuid = randomUUID();

    const expiresAt = Date.now() + Math.min(RECEIVE_LIFETIME, this.transfers.limits.retention);

    const channel = new EventChannel('receive', this.epoch, () => expiresAt);

    let closed = false;

    // Only the transfer owns this state. Renewing the files never extends QR access.
    const access: ReceiveAccess = {
      ...channel.access(() => !closed),
      id: uuid,
      expiresAt,
      receipt: createGrant(),
      close: () => {

        if (!closed) {
          closed = true;
          channel.changed();
        }
      },
    };

    const { writeToken } = await this.transfers[mode].create(uuid, access);

    return { uuid, writeToken, ...timing(access) };
  }

  status(mode: TransferMode, uuid: string, authorization?: string) {

    return this.transfers[mode].runReceive(uuid, authorization, (transfer, access) => ({
      readable: readable(transfer),
      receiptToken: access.receipt.token,
      ...timing(access),
    }));
  }

  stop(mode: TransferMode, uuid: string, authorization?: string) {

    const manager = this.transfers[mode];

    return manager.runReceive(uuid, authorization, async (transfer, access) => {

      access.close();

      manager.delivery.changed(transfer, false);

      if (canRemoveTransfer(transfer)) {
        await manager.storage.remove(transfer);
      }

      return { readable: readable(transfer) };
    });
  }
}
