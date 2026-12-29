import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { join } from 'node:path';
import { checkRoot } from '../common/file-system.js';
import { decodeFilename, encodeFilename } from '../common/storage-name.js';
import { minimumEncryptedBytes, requireSecureName } from '../secure/secure-files.js';
import { storedManifestBytes } from '../secure/secure-manifest.js';
import { FileMetadataStore } from './file-metadata.store.js';
import { TransferLimits } from './transfer-limits.js';
import { TransferManager } from './transfer-manager.js';
import { previewDirectory, stagingDirectory, storageRoots } from './transfer-paths.js';
import { TransferStorage } from './transfer-storage.js';

@Injectable()
export class TransferService implements OnModuleInit {

  readonly limits: TransferLimits;

  readonly standard: TransferManager;

  readonly secure: TransferManager;

  private readonly webRoot: string;

  constructor(
    config: ConfigService,
    private readonly metadata: FileMetadataStore,
  ) {

    this.limits = new TransferLimits(config);

    const roots = storageRoots(config);

    this.webRoot = roots.web;

    const standard = new TransferStorage(metadata, 'standard', roots.standard, this.limits);

    this.standard = new TransferManager(standard, {
      fileLimit: this.limits.fileBytes,
      minimumBytes: 0,
      encode: encodeFilename,
      validate: decodeFilename,
    });

    const secure = new TransferStorage(
      metadata,
      'secure',
      roots.secure,
      this.limits,
      storedManifestBytes,
    );

    this.secure = new TransferManager(secure, {
      fileLimit: this.limits.encryptedBytes,
      minimumBytes: minimumEncryptedBytes,
      encode: requireSecureName,
      validate: requireSecureName,
    });
  }

  async onModuleInit() {

    const stores = [this.standard.storage, this.secure.storage];

    await checkRoot(this.webRoot);

    // Validate all paths before either mode attempts startup cleanup.
    for (const { root } of stores) {
      await checkRoot(root);
      await checkRoot(join(root, previewDirectory));
      await checkRoot(join(root, stagingDirectory));
    }

    try {

      await this.metadata.initialize();

      for (const store of stores) {
        await store.restoreAll();
        await store.recountUnowned();
      }

    } catch (error) {

      await this.metadata.onApplicationShutdown();

      throw error;
    }
  }
}
