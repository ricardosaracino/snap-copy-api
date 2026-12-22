import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { join } from 'node:path';
import { checkRoot } from '../common/file-system.js';
import {
  decodeDisplayFilename,
  decodeFilename,
  encodeStorageName,
} from '../common/storage-name.js';
import { minimumEncryptedBytes, requireSecureName, secureName } from '../secure/secure-files.js';
import { storedManifestBytes } from '../secure/secure-manifest.js';
import { TransferLimits } from './transfer-limits.js';
import { TransferManager } from './transfer-manager.js';
import { storageRoots } from './transfer-paths.js';
import { TransferStorage } from './transfer-storage.js';

@Injectable()
export class TransferService implements OnModuleInit {

  readonly limits: TransferLimits;

  readonly standard: TransferManager;

  readonly secure: TransferManager;

  private readonly webRoot: string;

  constructor(config: ConfigService) {

    this.limits = new TransferLimits(config);

    const roots = storageRoots(config);

    this.webRoot = roots.web;

    const standard = new TransferStorage(roots.standard, this.limits);

    this.standard = new TransferManager(standard, {
      mode: 'standard',
      fileLimit: this.limits.fileBytes,
      minimumBytes: 0,
      encode: encodeStorageName,
      decode: decodeDisplayFilename,
      validate: decodeFilename,
    });

    const secure = new TransferStorage(roots.secure, this.limits, storedManifestBytes);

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

    await checkRoot(this.webRoot);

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
