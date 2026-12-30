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
import { transferMode } from './transfer-routes.js';

interface Operation {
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
      TicketScope: { properties: { mode: { $ref: '#/components/schemas/ReceiveMode' } } },
    });
    for (const operation of [
      spec.paths['/receive']['post'],
      spec.paths['/event-tickets']['post'],
      spec.paths['/secure/manifest/{uuid}']['put'],
    ]) {
      expect(Object.keys(operation.responses)).toEqual(expect.arrayContaining(['400', '413', '415']));
      expect(operation.responses['415']).toEqual({ $ref: '#/components/responses/JsonRequired' });
    }
  });

  it('exposes the same operations except for large previews and manifests', () => {
    expect(shared).toHaveLength(8);
    expect(secure).toEqual([
      ...shared.map(route => route.replace(' /', ' /secure/')),
      'get /secure/manifest/{uuid}',
      'put /secure/manifest/{uuid}',
    ].sort());
  });

  it('documents every API route exactly once', () => {
    const routes = Object.entries(spec.paths).flatMap(([path, operations]) =>
      Object.keys(operations)
        .filter(method => method !== 'parameters')
        .map(method => method + ' ' + path),
    );
    expect([
      ...standard,
      ...secure,
      ...controllerRoutes(EnvironmentController),
      ...controllerRoutes(ReceiveController),
      ...controllerRoutes(EventTicketsController),
      ...controllerRoutes(MailController),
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
            'uuid', 'filename', 'size', 'expiresAt', 'thumbnailUrl', 'thumbnailLargeUrl',
          ]),
          properties: { uuid: id },
        },
        [listing]: {
          required: ['files'],
          properties: { files: { type: 'array', items: ref(file) } },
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
  });
});
