import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Subject } from 'rxjs';
import { z } from 'zod';
import { fileUuidSchema, requireFileUuid } from '../common/storage-name.js';
import {
  createGrant,
  grantDigest,
  grantToken,
  requireGrant,
  requireSender,
} from '../common/transfer-access.js';
import { requireManifest } from '../secure/secure-manifest.js';
import type { DeliveryAction, FileRecord } from './file-metadata.store.js';
import type { TransferManager } from './transfer-manager.js';
import { filePaths } from './transfer-paths.js';
import type { EventAccess, Transfer } from './transfer-storage.js';

type DeliveryChannel = Exclude<EventAccess['kind'], 'receive'>;

export const burnPolicy = z.strictObject({
  fileUuids: z.array(fileUuidSchema).nonempty(),
  enabled: z.boolean(),
});

const recoveryBody = z.strictObject({ recoveryToken: grantToken });

export function readBurnHeader(value?: string) {

  if (value !== undefined && value !== '1') {
    throw new BadRequestException();
  }

  return value === '1';
}

export function issueDelivery() {

  const receipt = createGrant();

  const recovery = createGrant();

  return {
    access: { digest: receipt.digest, recoveryDigest: recovery.digest },
    grant: { receiptToken: receipt.token, recoveryToken: recovery.token },
  };
}

function requireAccess(transfer: Transfer) {

  if (!transfer.delivery) {
    throw new NotFoundException();
  }

  return transfer.delivery;
}

function claimDigest(token?: string) {

  if (!token || !grantToken.safeParse(token).success) {
    throw new UnauthorizedException();
  }

  return grantDigest(token);
}

export class Delivery {

  readonly changes = new Subject<string>();

  private readonly epoch = randomUUID();

  private readonly revisions = new WeakMap<Transfer, { receipt: number; transfer: number }>();

  constructor(private readonly manager: TransferManager) {
  }

  private async apply(transfer: Transfer, action: DeliveryAction) {

    requireAccess(transfer);

    const { metadata, mode } = this.manager.storage;

    const result = await metadata.delivery(mode, transfer.uuid, action);

    if (result === 'conflict') {
      // A transfer may expire while the worker waits for the writer lock.
      if (action.type === 'rotate') {
        throw new UnauthorizedException();
      }

      // Closing a stream after expiry, removal or replacement requires no further work.
      if (action.type !== 'finish' && action.type !== 'abort') {
        throw new ConflictException();
      }
    }

    return result;
  }

  private channel(transfer: Transfer, kind: DeliveryChannel) {

    return this.manager.storage.mode + '-' + kind + '-' + transfer.uuid;
  }

  changed(transfer: Transfer, publicChange = true) {

    if (transfer.receive) {
      transfer.receive.changed();

      return;
    }

    const revisions = this.revisions.get(transfer);

    if (!revisions) {
      return;
    }

    revisions.receipt++;

    this.changes.next(this.channel(transfer, 'receipt'));

    if (publicChange) {
      revisions.transfer++;
      this.changes.next(this.channel(transfer, 'transfer'));
    }
  }

  eventScope(kind: DeliveryChannel, uuid: string, authorization?: string) {

    return this.manager.run(uuid, undefined, (transfer): EventAccess => {

      const access = requireAccess(transfer);

      if (kind === 'receipt') {
        requireSender(access, authorization);
      }

      const revisions = this.revisions.get(transfer) ?? { receipt: 0, transfer: 0 };

      this.revisions.set(transfer, revisions);

      return {
        id: this.channel(transfer, kind),
        kind,
        epoch: this.epoch,
        get revision() {

          return revisions[kind];
        },
        get expiresAt() {

          return transfer.expiresAt;
        },
        writable: () =>
          !transfer.removedPath &&
          transfer.expiresAt > Date.now() &&
          (kind === 'transfer' || transfer.delivery?.digest === access.digest),
      };
    });
  }

  async recover(uuid: string, body: unknown) {

    const request = recoveryBody.safeParse(body);

    if (!request.success) {
      throw new UnauthorizedException();
    }

    try {

      return await this.manager.run(uuid, undefined, async (transfer) => {

        const { recoveryDigest } = requireAccess(transfer);

        requireGrant(request.data.recoveryToken, recoveryDigest);

        const next = issueDelivery();

        const writer = createGrant();

        // Commit all three replacements together under the transfer lock.
        await this.apply(transfer, {
          type: 'rotate',
          access: next.access,
          writerDigest: writer.digest,
        });

        transfer.digest = writer.digest;

        transfer.delivery = next.access;

        this.changed(transfer, false);

        return { ...next.grant, writeToken: writer.token };
      });

    } catch (err) {

      if (err instanceof NotFoundException) {
        throw new UnauthorizedException();
      }

      throw err;
    }
  }

  status(uuid: string, authorization?: string) {

    return this.manager.run(uuid, undefined, async (transfer) => {

      requireSender(requireAccess(transfer), authorization);

      const { metadata, mode } = this.manager.storage;

      const [files, rows] = await Promise.all([
        this.manager.reader.list(transfer),
        metadata.receipts(mode, transfer.uuid),
      ]);

      return {
        files,
        receipts: rows.map((row) => ({
          uuid: row.uuid,
          savedAt: new Date(row.savedAt).toISOString(),
          burned: !!row.burned,
        })),
        expiresAt: new Date(transfer.expiresAt).toISOString(),
        ...(transfer.manifestJson ? { manifest: requireManifest(transfer.manifestJson) } : {}),
      };
    });
  }

  setBurn(uuid: string, authorization: string | undefined, body: z.infer<typeof burnPolicy>) {

    return this.manager.write(uuid, authorization, async (transfer) => {

      const result = await this.apply(transfer, { type: 'burn', ...body });

      if (result !== 'unchanged') {
        this.changed(transfer);
      }
    });
  }

  async claim(transfer: Transfer, file: FileRecord) {

    const { token, digest } = createGrant();

    await this.apply(transfer, { type: 'claim', fileUuid: file.uuid, digest });

    return {
      token,
      burn: file.burn,
      // Queue the final transition immediately so shutdown cannot overtake it.
      end: (complete: boolean) =>
        this.apply(transfer, {
          type: complete ? 'finish' : 'abort',
          fileUuid: file.uuid,
          digest,
        }),
    };
  }

  release(uuid: string, fileUuid: string, token?: string) {

    requireFileUuid(fileUuid);

    const digest = claimDigest(token);

    return this.manager.run(uuid, undefined, async (transfer) => {

      await this.apply(transfer, { type: 'release', fileUuid, digest });
    });
  }

  confirm(uuid: string, fileUuid: string, token?: string) {

    requireFileUuid(fileUuid);

    const digest = claimDigest(token);

    return this.manager.run(uuid, undefined, async (transfer) => {

      const result = await this.apply(transfer, { type: 'confirm', fileUuid, digest });

      if (typeof result !== 'object') {
        throw new Error('Missing download confirmation');
      }

      const { burned } = result;

      if (result.recorded) {
        if (result.burned) {
          transfer.count--;
          await this.manager.storage.discardPublication(transfer, {
            ...filePaths(transfer, fileUuid),
            size: result.size,
            previewBytes: result.previewBytes || undefined,
          });
        }

        this.changed(transfer, burned);
      }

      return { burned };
    });
  }
}
