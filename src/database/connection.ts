import { ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { databaseFiles } from './database-path.js';
import { schema } from './schema.js';
import type { Command, Results } from './sqlite.worker.js';

const MAX_PENDING = 64;

function metadataUnavailable() {

  return new ServiceUnavailableException('Transfer metadata unavailable');
}

interface Waiter {
  opening: boolean;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

// One synchronous connection on a dedicated worker. Replies follow submission order.
export class Connection {

  private started = false;

  private worker?: Worker;

  private readonly pending: Waiter[] = [];

  private closing?: Promise<void>;

  private createWorker() {

    const worker = new Worker(
      new URL('./sqlite.worker' + extname(import.meta.filename), import.meta.url),
    );

    worker.on('message', ({ failure, value }: { failure?: string; value?: unknown }) => {

      const waiter = this.pending.shift();

      if (failure) {
        waiter?.reject(waiter.opening ? new Error(failure) : metadataUnavailable());
      } else {
        waiter?.resolve(value);
      }
    });

    const stop = () => {

      this.worker = undefined;

      for (const waiter of this.pending.splice(0)) {
        waiter.reject(metadataUnavailable());
      }
    };

    worker.once('error', stop);
    worker.once('exit', stop);

    return worker;
  }

  send<T extends Command>(command: T): Promise<Results[T['kind']]> {

    return new Promise((resolve, reject) => {

      if (!this.worker || this.closing) {
        throw metadataUnavailable();
      }

      if (command.kind !== 'close' && this.pending.length >= MAX_PENDING) {
        throw new ServiceUnavailableException('Transfer metadata queue full');
      }

      this.worker.postMessage(command);

      this.pending.push({
        opening: command.kind === 'open',
        resolve: resolve as Waiter['resolve'],
        reject,
      });
    });
  }

  async open(config: ConfigService, install = false) {

    // Reserve this connection before any asynchronous path checks or first-install writes.
    if (this.started) {
      throw new Error('SQLite connection already used');
    }

    this.started = true;

    const files = await databaseFiles(config, install);

    const worker = this.createWorker();

    this.worker = worker;

    try {

      return await this.send({ kind: 'open', ...files, schema });

    } catch (error) {

      await worker.terminate();

      throw error;
    }
  }

  close() {

    const worker = this.worker;

    if (!worker) {
      return Promise.resolve();
    }

    this.closing ??= this.send({ kind: 'close' }).finally(async () => {

      await worker.terminate();
    });

    return this.closing;
  }
}
