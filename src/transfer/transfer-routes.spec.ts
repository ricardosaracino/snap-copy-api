import { RequestMethod, type Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { MetadataScanner } from '@nestjs/core';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import {
  ActiveTransferLimitException,
  ConcurrentUploadLimitException,
  FileCountExceededException,
  FilenameTooLongException,
  FileTooLargeException,
  StorageFullException,
  TransferTooLargeException,
} from '../common/upload-errors.js';
import { EventTicketsController } from '../events/event-tickets.controller.js';
import { MailController } from '../mail/mail.controller.js';
import { SecureController } from '../secure/secure.controller.js';
import { StandardController } from '../standard/standard.controller.js';
import { EnvironmentController } from './environment.controller.js';
import { ReceiveController } from './receive.controller.js';
import { eventKind, transferMode } from './transfer-routes.js';

interface Operation {
  operationId: string;
  responses: Record<string, unknown>;
  security?: Record<string, string[]>[];
}

const spec: {
  components: {
    schemas: {
      ApiError: { required: string[]; properties: { code: { type: string; enum: string[] } } };
    };
  };
  info: { version: string };
  paths: Record<string, Record<string, Operation>>;
  security: Operation['security'];
  servers: { url: string }[];
} = parse(readFileSync(new URL('../../openapi.yaml', import.meta.url), 'utf8'));

// Include inherited handlers as well as routes declared directly by each mode.
function controllerRoutes(controller: Type) {
  const prefix: string = Reflect.getMetadata(PATH_METADATA, controller);
  const methods = new MetadataScanner().getAllMethodNames(controller.prototype);
  const routes: string[] = [];
  for (const name of methods) {
    const handler = controller.prototype[name];
    const method: RequestMethod | undefined = Reflect.getMetadata(METHOD_METADATA, handler);
    if (method === undefined) {
      continue;
    }
    const path: string = Reflect.getMetadata(PATH_METADATA, handler);
    const segments = [prefix, path].flatMap(part => part.split('/')).filter(Boolean);
    const url = '/' + segments.join('/').replace(/:(\w+)/g, '{$1}');
    routes.push(RequestMethod[method].toLowerCase() + ' ' + url);
  }
  return routes.sort();
}

const standard = controllerRoutes(StandardController);
const secure = controllerRoutes(SecureController);
const shared = standard.filter(route => route !== 'get /thumbnail/large/{uuid}/{fileUuid}');

describe('API route contracts', () => {
  it('matches the package, lockfile and public API prefix', () => {
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const lock = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'));
    expect(lock.version).toBe(version);
    expect(lock.packages[''].version).toBe(version);
    expect(spec.info.version).toBe(version);
    expect(spec.servers.map(server => server.url)).toContain('/api/v' + version.split('.')[0]);
  });

  it('uses the same transfer modes and JSON errors for receive and ticket requests', () => {
    expect(spec.components.schemas).toMatchObject({
      ReceiveMode: { enum: transferMode.options },
      TicketScope: { properties: { kind: { enum: eventKind.options }, mode: { $ref: '#/components/schemas/ReceiveMode' } } },
    });
    for (const operation of [
      spec.paths['/receive']['post'],
      spec.paths['/event-tickets']['post'],
      spec.paths['/secure/manifest/{uuid}']['put'],
      ...['', '/secure'].flatMap(prefix => [
        spec.paths[prefix + '/transfer/{uuid}/recover']['post'],
        spec.paths[prefix + '/transfer/{uuid}/burn']['put'],
      ]),
    ]) {
      expect(Object.keys(operation.responses)).toEqual(expect.arrayContaining(['400', '413', '415']));
      expect(operation.responses['415']).toEqual({ $ref: '#/components/responses/JsonRequired' });
    }
  });

  it('exposes the same operations except for large previews and manifests', () => {
    expect(shared).toHaveLength(13);
    expect(secure).toEqual([
      ...shared.map(route => route.replace(' /', ' /secure/')),
      'get /secure/manifest/{uuid}',
      'put /secure/manifest/{uuid}',
    ].sort());
  });

  it('documents every API route exactly once', () => {
    const ids = new Set<string>();
    const routes: string[] = [];
    for (const [path, operations] of Object.entries(spec.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        if (method === 'parameters') {
          continue;
        }
        const name = method + ' ' + path;
        expect(operation.operationId, name).toMatch(/^[a-z][a-zA-Z0-9]+$/);
        expect(ids.has(operation.operationId), name).toBe(false);
        ids.add(operation.operationId);
        routes.push(name);
      }
    }
    expect([
      ...standard,
      ...secure,
      ...controllerRoutes(EnvironmentController),
      ...controllerRoutes(ReceiveController),
      ...controllerRoutes(EventTicketsController),
      ...controllerRoutes(MailController),
      // Swagger mounts its documentation outside the Nest controller router.
      'get /docs',
      'get /openapi.yaml',
    ].sort()).toEqual(routes.sort());
  });

  it.each([
    ['', ''],
    ['/secure', 'Secure'],
  ])('uses the same file schema for %s uploads and listings', (path, prefix) => {
    const file = prefix + 'FileResponse';
    const listing = prefix + 'ListFilesResponse';
    const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
    const id = ref('FileUuid');
    const json = (name: string) => ({ content: { 'application/json': { schema: ref(name) } } });

    expect(spec.paths[path + '/upload/{uuid}']['post'].responses['200']).toMatchObject(json(file));
    expect(spec.paths[path + '/download/{uuid}']['get'].responses['200']).toMatchObject(json(listing));
    expect(spec.components).toMatchObject({
      parameters: {
        FileUuid: { name: 'fileUuid', in: 'path', required: true, schema: id },
      },
      schemas: {
        [file]: {
          required: expect.arrayContaining([
            'uuid', 'filename', 'burn', 'size', 'expiresAt', 'thumbnailUrl', 'thumbnailLargeUrl',
          ]),
          properties: { uuid: id, burn: { type: 'boolean' } },
        },
        [listing]: {
          required: ['files', 'receipts'],
          properties: { files: { type: 'array', items: ref(file) }, receipts: { type: 'boolean' } },
        },
      },
    });
  });

  it.each(['', '/secure'])('documents sender-specific files and delivery headers for %s', prefix => {
    const route = prefix + '/transfer/{uuid}';
    const snapshot = prefix ? 'SecureSenderStatus' : 'SenderStatus';
    const schema = prefix ? 'SecureFileResponse' : 'FileResponse';
    expect(spec.paths[route + '/status']['get'].responses['200']).toEqual({
      $ref: '#/components/responses/' + snapshot,
    });
    expect(spec.components.schemas).toMatchObject({
      [snapshot]: {
        required: ['expiresAt', 'files', 'receipts'],
        properties: {
          files: { items: { $ref: '#/components/schemas/' + schema } },
          receipts: { items: { $ref: '#/components/schemas/DownloadReceipt' } },
        },
      },
    });
    expect(spec.components).toMatchObject({
      parameters: { UploadBurn: { name: 'X-Snap-Copy-Burn', in: 'header', schema: { enum: ['1'] } } },
      securitySchemes: { DeliveryClaim: { name: 'X-Snap-Copy-Claim', in: 'header' } },
    });
    expect(spec.paths[prefix + '/upload/{uuid}']['post']).toMatchObject({
      parameters: expect.arrayContaining([{ $ref: '#/components/parameters/UploadBurn' }]),
    });
  });

  it('issues claims on the original GET and accepts only release on the claim path', () => {
    for (const prefix of ['', '/secure']) {
      const path = prefix + '/download/{uuid}/{fileUuid}';
      const get = spec.paths[path]['get'];
      expect(get).toMatchObject({
        parameters: [{ $ref: '#/components/parameters/Uuid' }, { $ref: '#/components/parameters/FileUuid' }],
        responses: {
          '200': {
            headers: {
              'X-Snap-Copy-Claim': { $ref: '#/components/headers/DownloadClaim' },
              'X-Snap-Copy-Burn': { $ref: '#/components/headers/DownloadBurn' },
            },
          },
        },
      });
      const claim = spec.paths[prefix + '/transfer/{uuid}/claim/{fileUuid}'];
      expect(claim).toHaveProperty('delete');
      expect(claim).not.toHaveProperty('post');
    }
  });

  it('requires the complete sender grant for both creation routes', () => {
    for (const path of ['/transfer/{uuid}', '/secure/transfer/{uuid}']) {
      const create = spec.paths[path]['put'];
      expect(create.responses['201']).toEqual({ $ref: '#/components/responses/CreatedTransfer' });
      expect(create).toMatchObject({ parameters: [{ $ref: '#/components/parameters/Uuid' }] });
    }
    expect(spec.components).toMatchObject({
      headers: { TransferExpiresAt: { required: true } },
      responses: {
        CreatedTransfer: {
          headers: { 'Transfer-Expires-At': { $ref: '#/components/headers/TransferExpiresAt' } },
          content: {
            'application/json': {
              schema: { required: ['expiresAt', 'writeToken', 'receiptToken', 'recoveryToken'] },
            },
          },
        },
      },
    });
  });

  it('documents every upload error code as an optional top-level field', () => {
    const errors = [
      new FilenameTooLongException('Invalid filename'),
      new FileTooLargeException(),
      new FileCountExceededException(),
      new TransferTooLargeException(),
      new StorageFullException(),
      new ConcurrentUploadLimitException(),
      new ActiveTransferLimitException(),
    ];
    const schema = spec.components.schemas.ApiError;
    const codes = errors.map(error => (error.getResponse() as { code: string }).code);
    expect(schema.required).not.toContain('code');
    expect(schema.properties.code.type).toBe('string');
    expect([...schema.properties.code.enum].sort()).toEqual(codes.sort());
  });

  it.each(shared)('matches status codes and authentication for %s', route => {
    const [method, path] = route.split(' ');
    const plain = spec.paths[path][method];
    const encrypted = spec.paths['/secure' + path][method];
    expect(Object.keys(encrypted.responses).sort()).toEqual(Object.keys(plain.responses).sort());
    expect(encrypted.security ?? spec.security).toEqual(plain.security ?? spec.security);
    expect(plain.responses['403']).toEqual({ $ref: '#/components/responses/TransportDenied' });
  });
});
