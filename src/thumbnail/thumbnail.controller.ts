import { Controller, Get, Header, Param, StreamableFile } from '@nestjs/common';
import { ThumbnailService } from './thumbnail.service.js';

@Controller('thumbnail')
export class ThumbnailController {

  constructor(private readonly thumbnails: ThumbnailService) {
  }

  @Get('large/:uuid/:encFilename')
  @Header('Cache-Control', 'no-store')
  async getLarge(
    @Param('uuid') uuid: string,
    @Param('encFilename') encFilename: string,
  ): Promise<StreamableFile> {
    const thumbnail = await this.thumbnails.get(uuid, encFilename, 'large');
    return new StreamableFile(thumbnail.data, {
      type: 'image/webp',
      disposition: 'inline',
    });
  }

  @Get(':uuid/:encFilename')
  @Header('Cache-Control', 'no-store')
  async get(
    @Param('uuid') uuid: string,
    @Param('encFilename') encFilename: string,
  ): Promise<StreamableFile> {
    const thumbnail = await this.thumbnails.get(uuid, encFilename);
    return new StreamableFile(thumbnail.data, {
      type: 'image/webp',
      disposition: 'inline',
    });
  }
}
