import { Controller, Get } from '@nestjs/common';
import { transferRoutes } from './transfer-routes.js';
import { TransferService } from './transfer.service.js';

@Controller(transferRoutes.environment)
export class EnvironmentController {

  constructor(private readonly transfers: TransferService) {
  }

  @Get()
  environment() {

    const { fileBytes, files, transferBytes, retention } = this.transfers.limits;

    // Expose only public settings, never storage usage, paths or credentials.
    return {
      maxFileBytes: fileBytes,
      maxFilesPerTransfer: files,
      maxTransferBytes: transferBytes,
      uploadRetentionMinutes: retention / 60_000,
    };
  }
}
