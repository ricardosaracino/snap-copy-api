import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { ReceiveService } from './receive.service.js';
import { transferMode, transferRoutes } from './transfer-routes.js';

const options = z.strictObject({ mode: transferMode });

@Controller(transferRoutes.receive)
export class ReceiveController {

  constructor(private readonly receive: ReceiveService) {
  }

  @Post()
  @UseGuards(ThrottlerGuard)
  create(@Body({ schema: options }) input: z.infer<typeof options>) {

    return this.receive.create(input.mode);
  }

  @Get(':uuid')
  status(
    @Param('uuid') uuid: string,
    @Query({ schema: options }) input: z.infer<typeof options>,
    @Headers('authorization') authorization?: string,
  ) {

    return this.receive.status(input.mode, uuid, authorization);
  }

  @Delete(':uuid')
  stop(
    @Param('uuid') uuid: string,
    @Query({ schema: options }) input: z.infer<typeof options>,
    @Headers('authorization') authorization?: string,
  ) {

    return this.receive.stop(input.mode, uuid, authorization);
  }
}
