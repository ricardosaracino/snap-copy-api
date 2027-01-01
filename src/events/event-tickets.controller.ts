import { Body, Controller, Headers, Post, UseGuards } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { groupId } from '../common/storage-name.js';
import { eventKind, transferMode, transferRoutes } from '../transfer/transfer-routes.js';
import { EventsGateway } from './events.gateway.js';

const scope = z.strictObject({
  kind: eventKind,
  mode: transferMode,
  id: groupId,
});

@Controller(transferRoutes.tickets)
export class EventTicketsController {

  constructor(private readonly events: EventsGateway) {
  }

  @Post()
  @UseGuards(ThrottlerGuard)
  issue(
    @Body({ schema: scope }) body: z.infer<typeof scope>,
    @Headers('authorization') authorization: string | undefined,
  ) {

    return this.events.issue(body.mode, body.id, authorization, body.kind);
  }
}
