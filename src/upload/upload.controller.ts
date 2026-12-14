import {
  Controller,
  Delete,
  HttpCode,
  Param,
  ParseFilePipe,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';

import { UploadService } from './upload.service.js';

@Controller('upload')
export class UploadController {

  constructor(private readonly uploads: UploadService) {}

  @Post(':uuid')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('file'))
  upload(
    @Param('uuid') uuid: string,
    @UploadedFile(new ParseFilePipe()) file: Express.Multer.File,
  ) {

    return this.uploads.saveFile(uuid, file);
  }

  @Delete(':uuid/:encFilename')
  @HttpCode(204)
  deleteFile(
    @Param('uuid') uuid: string,
    @Param('encFilename') encFilename: string,
  ): Promise<void> {

    return this.uploads.deleteFile(uuid, encFilename);
  }
}
