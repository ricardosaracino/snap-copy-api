import { Body, Controller, Get, Headers, Param, Put, Res } from '@nestjs/common';
import type { Response } from 'express';
import { TransferHeaders } from '../transfer/transfer-headers.js';
import { transferPrefixes, transferRoutes } from '../transfer/transfer-routes.js';
import { TransferController } from '../transfer/transfer.controller.js';
import { TransferService } from '../transfer/transfer.service.js';
import { SecureService } from './secure.service.js';

@Controller(transferPrefixes.secure)
@TransferHeaders('secure')
export class SecureController extends TransferController {

  constructor(
    transfers: TransferService,
    private readonly secure: SecureService,
  ) {

    super(transfers.secure);
  }

  @Put(transferRoutes.manifest + '/:uuid')
  async publish(
    @Param('uuid') uuid: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() data: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {

    const created = await this.secure.publishManifest(uuid, authorization, data);

    response.status(created ? 201 : 204);
  }

  @Get(transferRoutes.manifest + '/:uuid')
  manifest(@Param('uuid') uuid: string, @Headers('authorization') authorization?: string) {

    return this.secure.manifest(uuid, authorization);
  }
}
