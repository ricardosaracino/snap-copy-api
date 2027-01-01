export interface FileResponse {
  /** Pass this value unchanged to download, thumbnail and deletion routes in either mode. */
  uuid: string;
  filename: string;
  burn: boolean;

  /** Stored original size in bytes, including encryption overhead for Secure Copy. */
  size: number;

  /** UTC deadline for starting downloads and previews, in ISO 8601 format. */
  expiresAt: string;

  thumbnailUrl: string | null;
  thumbnailLargeUrl: string | null;
}
