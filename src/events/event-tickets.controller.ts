import { Body, Controller, Headers, Post, UseGuards } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { z } from 'zod';
import { transferRoutes } from '../transfer/transfer-routes.js';
import { EventTickets, ticketScope } from './event-tickets.js';

@Controller(transferRoutes.tickets)
export class EventTicketsController {

  constructor(private readonly tickets: EventTickets) {
  }

  @Post()
  @UseGuards(ThrottlerGuard)
  issue(
    @Body({ schema: ticketScope }) body: z.infer<typeof ticketScope>,
    @Headers('authorization') authorization: string | undefined,
  ) {

    return this.tickets.issue(body, authorization);
  }
}
