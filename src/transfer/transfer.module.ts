import { Module } from '@nestjs/common';
import { EventTicketsController } from '../events/event-tickets.controller.js';
import { EventsGateway } from '../events/events.gateway.js';
import { EnvironmentController } from './environment.controller.js';
import { ReceiveController } from './receive.controller.js';
import { ReceiveService } from './receive.service.js';
import { TransferService } from './transfer.service.js';

@Module({
  controllers: [EnvironmentController, ReceiveController, EventTicketsController],
  providers: [TransferService, ReceiveService, EventsGateway],
  exports: [TransferService],
})
export class TransferModule {
}
