import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import type { TransferManager } from '../transfer/transfer-manager.js';
import { TransferService } from '../transfer/transfer.service.js';
import { readManifest, requireManifest, secureManifest } from './secure-manifest.js';

@Injectable()
export class SecureService {

  private readonly manager: TransferManager;

  constructor(transfers: TransferService) {

    this.manager = transfers.secure;
  }

  publishManifest(uuid: string, authorization: string | undefined, data: unknown) {

    return this.manager.run(uuid, authorization ?? '', async (transfer) => {

      const manifest = secureManifest.safeParse(data);

      if (!manifest.success) {
        throw new BadRequestException('Expected encryption details');
      }

      const serialized = JSON.stringify(manifest.data);

      const current = await readManifest(transfer.manifest);

      if (current) {
        if (JSON.stringify(current) !== serialized) {
          throw new ConflictException();
        }

        return false;
      }

      await this.manager.publishManifest(transfer, Buffer.from(serialized));

      return true;
    });
  }

  manifest(uuid: string, authorization?: string) {

    return this.manager.run(uuid, authorization, (transfer) => requireManifest(transfer.manifest));
  }
}
