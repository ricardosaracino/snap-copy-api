import {
  Delete,
  Get,
  Head,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Req,
  Res,
  StreamableFile,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import type { Readable } from 'node:stream';
import type { ThumbnailVariant } from '../common/preview-paths.js';
import type { ThumbnailService } from '../thumbnail/thumbnail.service.js';
import { receiveFiles } from './receive-files.js';
import type { TransferManager } from './transfer-manager.js';
import { transferRoutes } from './transfer-routes.js';
import { UploadTooLargeFilter } from './upload-too-large.filter.js';

function binaryFile(file: { stream: Readable; size: number }) {

  return new StreamableFile(file.stream, { type: 'application/octet-stream', length: file.size });
}

// Only Standard renders previews during upload.
export abstract class TransferController {

  protected constructor(
    private readonly manager: TransferManager,
    private readonly thumbnails?: ThumbnailService,
  ) {
  }

  @Put(transferRoutes.transfer + '/:uuid')
  @UseGuards(ThrottlerGuard)
  @HttpCode(201)
  create(@Param('uuid') uuid: string) {

    return this.manager.create(uuid);
  }

  @Head(transferRoutes.transfer + '/:uuid')
  @HttpCode(204)
  check(@Param('uuid') uuid: string) {

    return this.manager.check(uuid);
  }

  @Post(transferRoutes.upload + '/:uuid')
  @HttpCode(200)
  @UseFilters(UploadTooLargeFilter)
  upload(
    @Param('uuid') uuid: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {

    return this.manager.upload(
      uuid,
      request.headers.authorization,
      (store, limit, acceptsPreview) =>
        receiveFiles(request, response, store, limit, acceptsPreview),
      this.thumbnails,
    );
  }

  @Get(transferRoutes.download + '/:uuid')
  async list(@Param('uuid') uuid: string, @Headers('authorization') authorization?: string) {

    return { files: await this.manager.reader.listFiles(uuid, authorization) };
  }

  @Get(transferRoutes.download + '/:uuid/:encFilename')
  async download(
    @Param('uuid') uuid: string,
    @Param('encFilename') encFilename: string,
    @Res({ passthrough: true }) response: Response,
    @Headers('authorization') authorization?: string,
  ) {

    const file = await this.manager.reader.download(uuid, encFilename, authorization);

    if (file.filename) {
      response.attachment(file.filename).type('application/octet-stream');
    }

    return binaryFile(file);
  }

  @Get(transferRoutes.thumbnail + '/:uuid/:encFilename')
  thumbnail(
    @Param('uuid') uuid: string,
    @Param('encFilename') encFilename: string,
    @Headers('authorization') authorization?: string,
  ) {

    return this.preview(uuid, encFilename, authorization, 'small');
  }

  protected async preview(
    uuid: string,
    encFilename: string,
    authorization: string | undefined,
    variant: ThumbnailVariant,
  ) {

    const file = await this.manager.reader.thumbnail(uuid, encFilename, variant, authorization);

    if (Buffer.isBuffer(file)) {
      return new StreamableFile(file, { type: 'image/webp', disposition: 'inline' });
    }

    return binaryFile(file);
  }

  @Delete(transferRoutes.transfer + '/:uuid')
  @HttpCode(204)
  deleteTransfer(@Param('uuid') uuid: string, @Headers('authorization') authorization?: string) {

    return this.manager.delete(uuid, authorization);
  }

  @Delete(transferRoutes.upload + '/:uuid/:encFilename')
  @HttpCode(204)
  deleteFile(
    @Param('uuid') uuid: string,
    @Param('encFilename') encFilename: string,
    @Headers('authorization') authorization?: string,
  ): Promise<void> {

    return this.manager.delete(uuid, authorization, encFilename);
  }
}
