export interface FileResponseDto {
  encFilename: string;
  filename: string;
}

export interface FileListItemDto extends FileResponseDto {
  /** Original file size in bytes. */
  size: number;

  thumbnailUrl: string | null;
  thumbnailLargeUrl: string | null;
}
