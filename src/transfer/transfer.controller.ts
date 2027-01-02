import {
  BadRequestException,
  Body,
  Delete,
  Get,
  Head,
  Headers,
  HttpCode,
  Logger,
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
import type { z } from 'zod';
import type { ThumbnailVariant } from '../common/preview-paths.js';
import type { ThumbnailService } from '../thumbnail/thumbnail.service.js';
import { burnPolicy, readBurnHeader } from './delivery.js';
import { receiveFiles } from './receive-files.js';
import type { TransferManager } from './transfer-manager.js';
import {
  originalRoute,
  senderStatusRoute,
  transferRoute,
  transferRoutes,
} from './transfer-routes.js';
import { UploadTooLargeFilter } from './upload-too-large.filter.js';

const logger = new Logger('TransferController');

const claimRoute = transferRoute + '/claim/:fileUuid';

const claimHeader = 'X-Snap-Copy-Claim';

const burnHeader = 'X-Snap-Copy-Burn';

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

  @Put(transferRoute)
  @UseGuards(ThrottlerGuard)
  @HttpCode(201)
  create(@Param('uuid') uuid: string) {

    return this.manager.create(uuid);
  }

  @Get(senderStatusRoute)
  status(@Param('uuid') uuid: string, @Headers('authorization') authorization?: string) {

    return this.manager.delivery.status(uuid, authorization);
  }

  @Post(transferRoute + '/recover')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  recover(@Param('uuid') uuid: string, @Body() data: unknown) {

    return this.manager.delivery.recover(uuid, data);
  }

  @Put(transferRoute + '/burn')
  @HttpCode(204)
  burn(
    @Param('uuid') uuid: string,
    @Body({ schema: burnPolicy }) body: z.infer<typeof burnPolicy>,
    @Headers('authorization') authorization?: string,
  ) {

    return this.manager.delivery.setBurn(uuid, authorization, body);
  }

  @Delete(claimRoute)
  @HttpCode(204)
  release(
    @Param('uuid') uuid: string,
    @Param('fileUuid') fileUuid: string,
    @Headers(claimHeader) token?: string,
  ) {

    return this.manager.delivery.release(uuid, fileUuid, token);
  }

  @Post(claimRoute + '/confirm')
  @HttpCode(200)
  confirm(
    @Param('uuid') uuid: string,
    @Param('fileUuid') fileUuid: string,
    @Headers(claimHeader) token?: string,
  ) {

    return this.manager.delivery.confirm(uuid, fileUuid, token);
  }

  @Head(transferRoute)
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
      readBurnHeader(request.get(burnHeader)),
    );
  }

  @Get(transferRoutes.download + '/:uuid')
  list(@Param('uuid') uuid: string, @Headers('authorization') authorization?: string) {

    return this.manager.reader.listing(uuid, authorization);
  }

  @Get(originalRoute)
  async download(
    @Param('uuid') uuid: string,
    @Param('fileUuid') fileUuid: string,
    @Res({ passthrough: true }) response: Response,
    @Headers('authorization') authorization?: string,
  ) {

    const req = response.req;

    if (req.get(claimHeader) !== undefined || req.headers.range !== undefined) {
      throw new BadRequestException();
    }

    const file = await this.manager.reader.download(
      uuid,
      fileUuid,
      authorization,
      req.method === 'HEAD',
    );

    const { claim } = file;

    if (claim) {
      const finishClaim = () => {

        response.off('finish', finishClaim);
        response.off('close', finishClaim);

        const complete =
          response.writableFinished && file.stream.readableEnded && response.statusCode === 200;

        void claim.end(complete).catch(() => {

          logger.error('Unable to finalize a download claim');
        });
      };

      // The client can disconnect while we are opening the stream and reserving the file.
      if (response.destroyed) {
        file.stream.destroy();
        finishClaim();
      } else {
        // Queue the update at flush, even if the connection stays open.
        response.once('finish', finishClaim);
        response.once('close', finishClaim);
        response.set(claimHeader, claim.token);

        if (claim.burn) {
          response.set(burnHeader, '1');
        }

        response.append('Access-Control-Expose-Headers', [claimHeader, burnHeader].join(', '));
      }
    }

    if (file.filename) {
      response.attachment(file.filename).type('application/octet-stream');
    }

    return binaryFile(file);
  }

  @Get(transferRoutes.thumbnail + '/:uuid/:fileUuid')
  thumbnail(
    @Param('uuid') uuid: string,
    @Param('fileUuid') fileUuid: string,
    @Headers('authorization') authorization?: string,
  ) {

    return this.preview(uuid, fileUuid, authorization, 'small');
  }

  protected async preview(
    uuid: string,
    fileUuid: string,
    authorization: string | undefined,
    variant: ThumbnailVariant,
  ) {

    const file = await this.manager.reader.thumbnail(uuid, fileUuid, variant, authorization);

    if (Buffer.isBuffer(file)) {
      return new StreamableFile(file, { type: 'image/webp', disposition: 'inline' });
    }

    return binaryFile(file);
  }

  @Delete(transferRoute)
  @HttpCode(204)
  deleteTransfer(@Param('uuid') uuid: string, @Headers('authorization') authorization?: string) {

    return this.manager.delete(uuid, authorization);
  }

  @Delete(transferRoutes.upload + '/:uuid/:fileUuid')
  @HttpCode(204)
  deleteFile(
    @Param('uuid') uuid: string,
    @Param('fileUuid') fileUuid: string,
    @Headers('authorization') authorization?: string,
  ): Promise<void> {

    return this.manager.delete(uuid, authorization, fileUuid);
  }
}
