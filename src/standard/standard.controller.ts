import { Controller, Get, Headers, Param } from '@nestjs/common';
import { ThumbnailService } from '../thumbnail/thumbnail.service.js';
import { TransferHeaders } from '../transfer/transfer-headers.js';
import { largeThumbnailRoute, transferPrefixes } from '../transfer/transfer-routes.js';
import { TransferController } from '../transfer/transfer.controller.js';
import { TransferService } from '../transfer/transfer.service.js';

@Controller(transferPrefixes.standard)
@TransferHeaders('standard')
export class StandardController extends TransferController {

  constructor(transfers: TransferService, thumbnails: ThumbnailService) {

    super(transfers.standard, thumbnails);
  }

  @Get(largeThumbnailRoute + '/:uuid/:encFilename')
  largeThumbnail(
    @Param('uuid') uuid: string,
    @Param('encFilename') encFilename: string,
    @Headers('authorization') authorization?: string,
  ) {

    return this.preview(uuid, encFilename, authorization, 'large');
  }
}
