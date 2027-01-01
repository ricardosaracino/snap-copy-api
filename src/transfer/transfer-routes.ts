import { z } from 'zod';

export const transferRoutes = {
  environment: '/environment',
  transfer: '/transfer',
  receive: '/receive',
  tickets: '/event-tickets',
  events: '/events',
  upload: '/upload',
  download: '/download',
  thumbnail: '/thumbnail',
  manifest: '/manifest',
};

export const eventKind = z.enum(['receive', 'receipt', 'transfer']);

export type EventKind = z.infer<typeof eventKind>;

export const transferMode = z.enum(['standard', 'secure']);

export type TransferMode = z.infer<typeof transferMode>;

export const transferPrefixes = { standard: '', secure: '/secure' } satisfies Record<
  TransferMode,
  string
>;

export const transferRoute = transferRoutes.transfer + '/:uuid';

export const senderStatusRoute = transferRoute + '/status';

export const originalRoute = transferRoutes.download + '/:uuid/:fileUuid';

export const largeThumbnailRoute = transferRoutes.thumbnail + '/large';
