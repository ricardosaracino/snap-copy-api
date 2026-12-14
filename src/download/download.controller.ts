import { Controller, Get, Param, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';

import { DownloadService } from './download.service.js';

@Controller('download')
export class DownloadController {

  constructor(private readonly downloads: DownloadService) {}

  @Get(':uuid')
  async list(@Param('uuid') uuid: string) {

    return { files: await this.downloads.listFiles(uuid) };
  }

  @Get(':uuid/:encFilename')
  async download(
    @Param('uuid') uuid: string,
    @Param('encFilename') encFilename: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {

    const file = await this.downloads.getFile(uuid, encFilename);

    response.attachment(file.filename).type('application/octet-stream');

    return new StreamableFile(file.stream, { length: file.size });
  }
}
