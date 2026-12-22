export interface FileResponse {
  /** Pass this value unchanged to download, thumbnail and deletion routes in either mode. */
  slug: string;
  filename: string;

  /** Stored original size in bytes, including encryption overhead for Secure Share. */
  size: number;

  /** UTC deadline for starting downloads and previews, in ISO 8601 format. */
  expiresAt: string;

  thumbnailUrl: string | null;
  thumbnailLargeUrl: string | null;
}
