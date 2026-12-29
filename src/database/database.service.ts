import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fileId, groupId } from '../common/storage-name.js';
import { accessRecord, type AccessRecord, type Renewal } from '../common/transfer-access.js';
import {
  type ExpiredFile,
  FileMetadataStore,
  type FileRecord,
  type Mutation,
} from '../transfer/file-metadata.store.js';
import type { TransferMode } from '../transfer/transfer-routes.js';
import { Connection } from './connection.js';
import type { FileRow } from './sqlite.worker.js';

function transferIds(rows: { uuid: string }[]) {

  return rows.map(({ uuid }) => groupId.parse(uuid));
}

function fileRecord(row: FileRow): FileRecord {

  return {
    ...row,
    transferUuid: groupId.parse(row.transferUuid),
    filename: Buffer.from(row.filename).toString('utf8'),
    uuid: fileId.parse(row.uuid),
  };
}

@Injectable()
export class SqliteFileMetadataStore extends FileMetadataStore {

  private readonly connection = new Connection();

  private ready?: Promise<void>;

  constructor(private readonly config: ConfigService) {

    super();
  }

  initialize() {

    this.ready ??= this.connection.open(this.config).then(({ engine, schema }) => {

      new Logger(SqliteFileMetadataStore.name).log(
        `SQLite ${engine}, schema ${schema}, WAL enabled`,
      );
    });

    return this.ready;
  }

  async create(mode: TransferMode, uuid: string, record: AccessRecord) {

    if (!(await this.connection.send({ kind: 'create', mode, uuid, record }))) {
      throw new ConflictException();
    }
  }

  async transfer(mode: TransferMode, uuid: string) {

    const row = await this.connection.send({ kind: 'transfer', mode, uuid });

    const result = accessRecord.safeParse(row);

    if (!result.success) {
      throw new NotFoundException();
    }

    return result.data;
  }

  async commit(mode: TransferMode, change: Renewal, mutation?: Mutation) {

    const result = await this.connection.send({ kind: 'commit', mode, change, mutation });

    if (result === 'closed') {
      throw new UnauthorizedException();
    }

    if (result !== 'committed') {
      throw new NotFoundException();
    }
  }

  async expiredTransfers(mode: TransferMode, now: number) {

    const rows = await this.connection.send({ kind: 'expiredTransfers', mode, now });

    return new Set(transferIds(rows));
  }

  async groups(mode: TransferMode) {

    return transferIds(await this.connection.send({ kind: 'groups', mode }));
  }

  async files(mode: TransferMode, uuid: string) {

    const rows = await this.connection.send({ kind: 'list', mode, uuid });

    return rows.map(fileRecord);
  }

  async find(mode: TransferMode, uuid: string, fileUuid: string) {

    const row = await this.connection.send({ kind: 'get', mode, uuid, fileUuid });

    return row && fileRecord(row);
  }

  async findByName(mode: TransferMode, uuid: string, filename: string) {

    const row = await this.connection.send({ kind: 'byName', mode, uuid, filename });

    return row && fileRecord(row);
  }

  async *expired(mode: TransferMode, now: number, uuid?: string) {

    const limit = 128;

    let after = -1;
    let id = 0;
    let rows: ExpiredFile[];

    do {
      rows = await this.connection.send({ kind: 'expired', mode, uuid, now, after, id, limit });

      const last = rows.at(-1);

      if (!last) {
        return;
      }

      yield rows.map((row) => ({ ...row, transferUuid: groupId.parse(row.transferUuid) }));
      after = last.expiresAt;
      id = last.id;
    } while (rows.length === limit);
  }

  remove(id: number) {

    return this.connection.send({ kind: 'remove', id });
  }

  clear(mode: TransferMode, uuid: string) {

    return this.connection.send({ kind: 'clear', mode, uuid });
  }

  onApplicationShutdown() {

    return this.connection.close();
  }
}
