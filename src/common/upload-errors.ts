import {
  BadRequestException,
  HttpStatus,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';

export class FilenameTooLongException extends BadRequestException {

  constructor(message: string) {

    super({
      statusCode: HttpStatus.BAD_REQUEST,
      error: 'Bad Request',
      message,
      code: 'FILENAME_TOO_LONG',
    });
  }
}

abstract class UploadTooLargeException extends PayloadTooLargeException {

  protected constructor(code: string, message: string) {

    super({ statusCode: HttpStatus.PAYLOAD_TOO_LARGE, error: 'Payload Too Large', message, code });
  }
}

export class FileTooLargeException extends UploadTooLargeException {

  constructor() {

    super('FILE_TOO_LARGE', 'Payload Too Large');
  }
}

export class TransferTooLargeException extends UploadTooLargeException {

  constructor() {

    super('TRANSFER_TOO_LARGE', 'Transfer limit reached');
  }
}

export class FileCountExceededException extends UploadTooLargeException {

  constructor() {

    super('FILE_COUNT_EXCEEDED', 'File limit reached');
  }
}

export class StorageFullException extends UploadTooLargeException {

  constructor() {

    super('STORAGE_FULL', 'Storage limit reached');
  }
}

abstract class TransferBusyException extends ServiceUnavailableException {

  protected constructor(code: string, message: string) {

    super({
      statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      error: 'Service Unavailable',
      message,
      code,
    });
  }
}

export class ConcurrentUploadLimitException extends TransferBusyException {

  constructor() {

    super('UPLOAD_LIMIT_REACHED', 'Concurrent upload limit reached');
  }
}

export class ActiveTransferLimitException extends TransferBusyException {

  constructor() {

    super('TRANSFER_LIMIT_REACHED', 'Active transfer limit reached');
  }
}
