import { request } from 'node:http';

const boundary = 'boundary';

export const endMultipart = `\r\n--${boundary}--\r\n`;

export function filePart(filename: string, field: 'file' | 'thumbnail' = 'file') {
  return `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\n` +
    'Content-Type: application/octet-stream\r\n\r\n';
}

// Leave the body open so tests can stop, revoke or inspect a request while it is streaming.
export function openUpload(
  url: string,
  authorization: string,
  { connection = 'close', length }: { connection?: 'close' | 'keep-alive'; length?: number } = {},
) {
  return request(url, {
    method: 'POST',
    headers: {
      'Authorization': authorization,
      'Connection': connection,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      ...(length === undefined ? {} : { 'Content-Length': length }),
    },
  });
}
