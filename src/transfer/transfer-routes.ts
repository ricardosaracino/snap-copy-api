export const transferRoutes = {
  transfer: '/transfer',
  upload: '/upload',
  download: '/download',
  thumbnail: '/thumbnail',
  manifest: '/manifest',
};

export const transferPrefixes = { standard: '', secure: '/secure' };

export type TransferMode = keyof typeof transferPrefixes;

export const largeThumbnailRoute = transferRoutes.thumbnail + '/large';
