import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import type { TransferManager } from '../transfer/transfer-manager.js';
import { TransferService } from '../transfer/transfer.service.js';
import { requireManifest, secureManifest } from './secure-manifest.js';

@Injectable()
export class SecureService {

  private readonly manager: TransferManager;

  constructor(transfers: TransferService) {

    this.manager = transfers.secure;
  }

  publishManifest(uuid: string, authorization: string | undefined, data: unknown) {

    return this.manager.write(uuid, authorization, (transfer) => {

      const manifest = secureManifest.safeParse(data);

      if (!manifest.success) {
        throw new BadRequestException('Expected encryption details');
      }

      const serialized = JSON.stringify(manifest.data);

      if (transfer.manifestJson !== null) {
        const current = requireManifest(transfer.manifestJson);

        if (JSON.stringify(current) !== serialized) {
          throw new ConflictException();
        }
      }

      return this.manager.publishManifest(transfer, serialized);
    });
  }

  manifest(uuid: string, authorization?: string) {

    return this.manager.run(uuid, authorization, (transfer) =>
      requireManifest(transfer.manifestJson),
    );
  }
}
