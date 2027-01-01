import { NotFoundException, type OnApplicationShutdown } from '@nestjs/common';
import type { AccessRecord, DeliveryAccess, Renewal } from '../common/transfer-access.js';
import { checkFileExpiry } from '../common/upload-retention.js';
import type { TransferMode } from './transfer-routes.js';

export interface FileRecord {
  id: number;
  uuid: string;
  filename: string;
  burn: boolean;
  size: number;
  thumbnailBytes: number;
  thumbnailLargeBytes: number;
  createdAt: number;
  expiresAt: number;
}

export interface ExpiredFile extends Pick<FileRecord, 'id' | 'uuid' | 'expiresAt'> {
  transferUuid: string;
}

export type SavedFile = Omit<FileRecord, 'id'>;

// The worker resolves the transfer from the authenticated renewal, never from a client ID.
export type Mutation =
  { save: SavedFile; replaceId?: number } | { remove: number } | { manifest: string };

export interface ReceiptRow {
  uuid: string;
  savedAt: number;
  burned: number;
}

export type DeliveryAction =
  | { type: 'rotate'; access: DeliveryAccess; writerDigest: string }
  | { type: 'burn'; fileUuids: string[]; enabled: boolean }
  | {
      type: 'claim' | 'finish' | 'abort' | 'release' | 'confirm';
      fileUuid: string;
      digest: string;
    };

type Confirmation =
  | { recorded: false; burned: boolean }
  | { recorded: true; burned: false }
  | { recorded: true; burned: true; size: number; previewBytes: number };

export type DeliveryResult = 'ok' | 'conflict' | 'unchanged' | Confirmation;

export abstract class FileMetadataStore implements OnApplicationShutdown {

  abstract delivery(
    mode: TransferMode,
    uuid: string,
    action: DeliveryAction,
  ): Promise<DeliveryResult>;

  abstract receipts(mode: TransferMode, uuid: string): Promise<ReceiptRow[]>;

  abstract initialize(): Promise<void>;

  abstract create(mode: TransferMode, uuid: string, record: AccessRecord): Promise<void>;

  abstract transfer(mode: TransferMode, uuid: string): Promise<AccessRecord>;

  abstract commit(mode: TransferMode, change: Renewal, mutation?: Mutation): Promise<void>;

  abstract expiredTransfers(mode: TransferMode, now: number): Promise<Set<string>>;

  abstract groups(mode: TransferMode): Promise<string[]>;

  abstract files(mode: TransferMode, uuid: string, now?: number): Promise<FileRecord[]>;

  abstract findByName(
    mode: TransferMode,
    uuid: string,
    filename: string,
  ): Promise<FileRecord | undefined>;

  abstract claimFileUuid(uuid: string): Promise<boolean>;

  abstract releaseFileUuid(uuid: string): void;

  abstract find(
    mode: TransferMode,
    uuid: string,
    fileUuid: string,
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
