import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { join, resolve } from 'node:path';
import { checkRoot } from '../common/file-system.js';
import {
  decodeDisplayFilename,
  decodeFilename,
  encodeStorageName,
  uploadRoot,
} from '../common/storage-name.js';
import {
  minimumEncryptedBytes,
  requireSecureName,
  secureName,
  secureRoot,
} from '../secure/secure-files.js';
import { storedManifestBytes } from '../secure/secure-manifest.js';
import { TransferLimits } from './transfer-limits.js';
import { TransferManager } from './transfer-manager.js';
import { TransferStorage } from './transfer-storage.js';

@Injectable()
export class TransferService implements OnModuleInit {

  readonly limits: TransferLimits;

  readonly standard: TransferManager;

  readonly secure: TransferManager;

  constructor(private readonly config: ConfigService) {

    this.limits = new TransferLimits(config);

    const standard = new TransferStorage(uploadRoot(config), this.limits);

    this.standard = new TransferManager(standard, {
      mode: 'standard',
      fileLimit: this.limits.fileBytes,
      minimumBytes: 0,
      encode: encodeStorageName,
      decode: decodeDisplayFilename,
      validate: decodeFilename,
    });

    const secure = new TransferStorage(
      secureRoot(config, standard.root),
      this.limits,
      storedManifestBytes,
    );

    this.secure = new TransferManager(secure, {
      mode: 'secure',
      fileLimit: this.limits.encryptedBytes,
      minimumBytes: minimumEncryptedBytes,
      encode: requireSecureName,
      decode: secureName,
      validate: requireSecureName,
    });
  }

  async onModuleInit() {

    const stores = [this.standard.storage, this.secure.storage];

    await checkRoot(resolve(this.config.get<string>('WEB_ROOT', './public')));

    // Validate all paths before either mode attempts startup cleanup.
    for (const { root } of stores) {
      await checkRoot(root);
      await checkRoot(join(root, '.thumbs'));
      await checkRoot(join(root, '.incoming'));
    }

    for (const store of stores) {
      await store.restoreAll();
      await store.recountUnowned();
    }
  }
}
