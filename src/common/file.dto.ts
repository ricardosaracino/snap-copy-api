export interface FileResponseDto {
  encFilename: string;
  filename: string;
}

export interface FileListItemDto extends FileResponseDto {
  /** Original file size in bytes. */
  size: number;

  /** Time the file becomes eligible for cleanup in ISO 8601 UTC. */
  expiresAt: string;

  thumbnailUrl: string | null;
  thumbnailLargeUrl: string | null;
}
