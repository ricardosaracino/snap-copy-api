import { BadRequestException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PRIVATE_FILE_MODE, requireFile } from '../common/file-system.js';
import type { UploadLimit } from './transfer-limits.js';

export class StagedUpload {

  readonly path: string;

  readonly finished: Promise<void>;

  readonly controller = new AbortController();

  size = 0;

  ownsFile = false;

  constructor(
    directory: string,
    source: Readable,
    private readonly limit: UploadLimit,
    reserve: (bytes: number) => void,
  ) {

    this.path = join(directory, randomUUID());
    this.finished = this.write(source, reserve);
  }

  async verify(minimumBytes = 0) {

    const file = await requireFile(this.path, this.limit.bytes);

    if (this.controller.signal.aborted || file.size !== this.size) {
      throw new NotFoundException();
    }

    if (this.size < minimumBytes) {
      throw new BadRequestException('Incomplete ciphertext');
    }
  }

  private async write(source: Readable, reserve: (bytes: number) => void) {

    const count = (chunk: Buffer) => {

      if (this.size + chunk.length > this.limit.bytes) {
        throw new this.limit.exception();
      }

      reserve(chunk.length);

      this.size += chunk.length;
    };

    // Keep the request socket out of pipeline so it can still carry a 413 response.
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {

        try {

          count(chunk);
          callback(null, chunk);

        } catch (error) {

          callback(error as Error);
        }
      },
    });

    const interrupted = () => meter.destroy(new BadRequestException('Incomplete upload'));

    const closed = () => {

      if (!source.readableEnded) {
        interrupted();
      }
    };

    source.once('aborted', interrupted);
    source.once('error', interrupted);
    source.once('close', closed);

    try {

      if (source.destroyed) {
        throw new BadRequestException('Incomplete upload');
      }

      const file = createWriteStream(this.path, { flags: 'wx', mode: PRIVATE_FILE_MODE });

      // A failed exclusive open must never give cleanup ownership of someone else's path.
      file.once('open', () => {

        this.ownsFile = true;
      });

      const done = pipeline(meter, file, { signal: this.controller.signal });

      source.pipe(meter);
      await done;

    } catch (error) {

      if (this.controller.signal.aborted) {
        throw new NotFoundException();
      }

      throw error;

    } finally {

      source.unpipe(meter);
      source.off('aborted', interrupted);
      source.off('error', interrupted);
      source.off('close', closed);
    }
  }
}
