import { Controller, Get, Header, Param, StreamableFile } from '@nestjs/common';

import { ThumbnailService, type ThumbnailVariant } from './thumbnail.service.js';

@Controller('thumbnail')
export class ThumbnailController {

  constructor(private readonly thumbnails: ThumbnailService) {}

  @Get('large/:uuid/:encFilename')
  @Header('Cache-Control', 'no-store')
  getLarge(
    @Param('uuid') uuid: string,
    @Param('encFilename') encFilename: string,
  ): Promise<StreamableFile> {

    return this.preview(uuid, encFilename, 'large');
  }

  @Get(':uuid/:encFilename')
  @Header('Cache-Control', 'no-store')
  get(
    @Param('uuid') uuid: string,
    @Param('encFilename') encFilename: string,
  ): Promise<StreamableFile> {

    return this.preview(uuid, encFilename, 'small');
  }

  private async preview(
    uuid: string,
    encFilename: string,
    variant: ThumbnailVariant,
  ): Promise<StreamableFile> {

    const data = await this.thumbnails.get(uuid, encFilename, variant);

    return new StreamableFile(data, {
      type: 'image/webp',
      disposition: 'inline',
    });
  }
}
