import { NotFoundException, type OnApplicationShutdown } from '@nestjs/common';
import type { AccessRecord, Renewal } from '../common/transfer-access.js';
import { checkFileExpiry } from '../common/upload-retention.js';
import type { TransferMode } from './transfer-routes.js';

export interface FileRecord {
  id: number;
  uuid: string;
  transferUuid: string;
  filename: string;
  size: number;
  thumbnailBytes: number;
  thumbnailLargeBytes: number;
  createdAt: number;
  expiresAt: number;
}

export type ExpiredFile = Pick<FileRecord, 'id' | 'transferUuid' | 'uuid' | 'expiresAt'>;

export type SavedFile = Omit<FileRecord, 'id' | 'transferUuid'>;

// The worker resolves the transfer from the authenticated renewal, never from a client ID.
export type Mutation = { save: SavedFile } | { remove: number } | { manifest: string };

export abstract class FileMetadataStore implements OnApplicationShutdown {

  abstract initialize(): Promise<void>;

  abstract create(mode: TransferMode, uuid: string, record: AccessRecord): Promise<void>;

  abstract transfer(mode: TransferMode, uuid: string): Promise<AccessRecord>;

  abstract commit(mode: TransferMode, change: Renewal, mutation?: Mutation): Promise<void>;

  abstract expiredTransfers(mode: TransferMode, now: number): Promise<Set<string>>;

  abstract groups(mode: TransferMode): Promise<string[]>;

  abstract files(mode: TransferMode, uuid: string): Promise<FileRecord[]>;

  abstract find(
    mode: TransferMode,
    uuid: string,
    fileUuid: string,
  ): Promise<FileRecord | undefined>;

  abstract findByName(
    mode: TransferMode,
    uuid: string,
    filename: string,
  ): Promise<FileRecord | undefined>;

  abstract expired(mode: TransferMode, now: number, uuid?: string): AsyncIterable<ExpiredFile[]>;

  abstract remove(id: number): Promise<void>;

  abstract clear(mode: TransferMode, uuid: string): Promise<void>;

  abstract onApplicationShutdown(): Promise<void>;

  async available(mode: TransferMode, uuid: string, fileUuid: string) {

    const file = await this.find(mode, uuid, fileUuid);

    if (!file) {
      throw new NotFoundException('File not found');
    }

    checkFileExpiry(file.expiresAt);

    return file;
  }
}
