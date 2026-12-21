import { RequestMethod, type Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { MetadataScanner } from '@nestjs/core';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { MailController } from '../mail/mail.controller.js';
import { SecureController } from '../secure/secure.controller.js';
import { StandardController } from '../standard/standard.controller.js';
import { EnvironmentController } from './environment.controller.js';

interface Operation {
  responses: Record<string, unknown>;
  security?: Record<string, string[]>[];
}

const spec: {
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
const shared = standard.filter(route => route !== 'get /thumbnail/large/{uuid}/{encFilename}');

describe('API route contracts', () => {
  it('matches the package version and public API prefix', () => {
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(spec.info.version).toBe(version);
    expect(spec.servers.map(server => server.url)).toContain('/api/v' + version.split('.')[0]);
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
      ...controllerRoutes(MailController),
    ].sort()).toEqual(routes.sort());
  });

  it.each(shared)('matches status codes and authentication for %s', route => {
    const [method, path] = route.split(' ');
    const plain = spec.paths[path][method];
    const encrypted = spec.paths['/secure' + path][method];
    expect(Object.keys(encrypted.responses).sort()).toEqual(Object.keys(plain.responses).sort());
    expect(encrypted.security ?? spec.security).toEqual(plain.security ?? spec.security);
  });
});
