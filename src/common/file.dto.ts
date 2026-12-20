export interface FileResponseDto {
  encFilename: string;
  filename: string;
}

export interface FileListItemDto extends FileResponseDto {
  /** Original file size in bytes. */
  size: number;

  /** UTC deadline for starting downloads and previews, in ISO 8601 format. */
  expiresAt: string;

  thumbnailUrl: string | null;
  thumbnailLargeUrl: string | null;
}
