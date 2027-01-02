import { Module } from '@nestjs/common';
import { SqliteFileMetadataStore } from '../database/database.service.js';
import { EventTicketsController } from '../events/event-tickets.controller.js';
import { EventTickets } from '../events/event-tickets.js';
import { EventsGateway } from '../events/events.gateway.js';
import { EnvironmentController } from './environment.controller.js';
import { FileMetadataStore } from './file-metadata.store.js';
import { ReceiveController } from './receive.controller.js';
import { ReceiveService } from './receive.service.js';
import { TransferService } from './transfer.service.js';

@Module({
  controllers: [EnvironmentController, ReceiveController, EventTicketsController],
  providers: [
    { provide: FileMetadataStore, useClass: SqliteFileMetadataStore },
    TransferService,
    ReceiveService,
    EventTickets,
    EventsGateway,
  ],
  exports: [TransferService],
})
export class TransferModule {
}
