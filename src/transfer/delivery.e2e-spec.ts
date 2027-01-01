import { ServiceUnavailableException } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { get, type IncomingMessage, type Server } from 'node:http';
import { join } from 'node:path';
import request from 'supertest';
import { closeTestApp, createTransferTestApp } from '../../test/create-test-app.js';
import { withDatabase } from '../../test/database.js';
import { createSender } from '../../test/groups.js';
import { manifestFixture } from '../../test/manifest.js';
import { png } from '../../test/preview.js';
import { createTestDirectory } from '../../test/temp-directory.js';
import { FileMetadataStore } from './file-metadata.store.js';
import { TransferService } from './transfer.service.js';

describe.each(['', '/secure'])('Delivery %s', prefix => {
  let root: string;
  let app: NestExpressApplication;
  let server: Server;
  let uuid: string;
  let route: string;
  let listing: string;
  let writer: string;
  let receipt: string;
  let recoveryToken: string;

  const mode = prefix ? 'secure' : 'standard';
  const header = 'X-Snap-Copy-Claim';
  const auth = 'Authorization';
  const recover = (value: string) => request(server).post(route + '/recover').send({ recoveryToken: value });
  const status = () => request(server).get(route + '/status').set(auth, receipt);
  const upload = (name = randomBytes(48).toString('base64url')) =>
    request(server).post(prefix + '/upload/' + uuid).set(auth, writer)
      .attach('file', randomBytes(64), name);
  const download = (id: string) => request(server).get(listing + '/' + id);
  const claimUrl = (id: string) => route + '/claim/' + id;
  const release = (id: string, token: string) => request(server).delete(claimUrl(id)).set(header, token);
  async function read(id: string, burn = false): Promise<string> {
    const response = await download(id)
      .expect(200)
      .expect('Cache-Control', 'no-store')
      .expect(header, /^[\w-]{43}$/);
    expect(response.headers['x-snap-copy-burn']).toBe(burn ? '1' : undefined);
    const exposed = response.headers['access-control-expose-headers'].toLowerCase().split(/,\s*/);
    expect(exposed).toEqual(expect.arrayContaining([
      'x-snap-copy-claim', 'x-snap-copy-burn', 'transfer-expires-at',
    ]));
    return response.headers['x-snap-copy-claim'];
  }
  const confirm = (id: string, token: string) =>
    request(server).post(claimUrl(id) + '/confirm').set(header, token);
  const policy = (ids: string[], enabled: boolean) => request(server).put(route + '/burn')
    .set(auth, writer).send({ fileUuids: ids, enabled });

  async function start() {
    app = await createTransferTestApp(root);
    server = app.getHttpServer();
  }

  beforeEach(async () => {
    root = await createTestDirectory('delivery');
    await start();
    uuid = randomUUID();
    route = prefix + '/transfer/' + uuid;
    listing = prefix + '/download/' + uuid;
    const grant = await createSender(server, route);
    writer = 'Bearer ' + grant.writeToken;
    receipt = 'Bearer ' + grant.receiptToken;
    recoveryToken = grant.recoveryToken;
    if (prefix) {
      await request(server).put(prefix + '/manifest/' + uuid).set(auth, writer)
        .send(manifestFixture).expect(201);
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeTestApp(app, root);
  });

  it('requires secure transport for delivery routes and headers in production', async () => {
    const id = (await upload().expect(200)).body.uuid;
    const token = await read(id);
    vi.stubEnv('NODE_ENV', 'production');
    try {
      await request(server).put(route).expect(403);
      await request(server).delete(route).set(auth, writer).expect(403);
      await request(server).head(route).set(auth, writer).expect(403);
      await request(server).head(route).expect(204);
      await request(server).get(listing).expect(200);
      await request(server).get(listing).set(auth, writer).expect(403);
      await request(server).get(listing).set(auth, writer).set('X-Forwarded-Proto', 'https').expect(200);
      const preview = '/thumbnail/' + uuid + '/' + id;
      await request(server).get(prefix + preview).set(auth, writer).expect(403);
      await request(server).get(prefix + preview).expect(404);
      if (prefix) {
        const manifest = prefix + '/manifest/' + uuid;
        await request(server).put(manifest).set(auth, writer).send(manifestFixture).expect(403);
        await request(server).get(manifest).set(auth, writer).expect(403);
        await request(server).get(manifest).expect(200);
        await request(server).put(manifest).set(auth, writer).set('X-Forwarded-Proto', 'https')
          .send(manifestFixture).expect(204);
      } else {
        await request(server).get('/thumbnail/large/' + uuid + '/' + id).set(auth, writer).expect(403);
      }
      await status().expect('Cache-Control', 'no-store').expect(403);
      await recover(recoveryToken).expect(403);
      await policy([id], true).expect(403);
      await upload().expect(403);
      await upload().set('X-Snap-Copy-Burn', '1').expect(403);
      await download(id).expect(403);
      await release(id, token).expect(403);
      await download(id).set('X-Forwarded-Proto', 'https').expect(200);
      await confirm(id, token).expect(403);
      await status().set('X-Forwarded-Proto', 'https').expect(200);
      await request(server).delete(route).set(auth, writer).set('X-Forwarded-Proto', 'https').expect(204);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rotates the sender link, receipt and write credentials together exactly once', async () => {
    await recover('001234').expect(401);
    await request(server).post(route + '/recover').send({ code: '001234' }).expect(401);
    await recover(receipt.slice(7)).expect(401);
    await recover(writer.slice(7)).expect(401);
    await upload().expect(200);
    await request(server).get(route + '/status').expect(401);
    await request(server).get(route + '/status').set(auth, writer).expect(401);
    const results = await Promise.all([recover(recoveryToken), recover(recoveryToken)]);
    expect(results.map(r => r.status).sort((a, b) => a - b)).toEqual([200, 401]);
    const next = results.find(r => r.status === 200)!.body;
    expect(next.recoveryToken).toMatch(/^[\w-]{43}$/);
    expect(next.writeToken).toMatch(/^[\w-]{43}$/);
    expect(next.recoveryToken).not.toBe(recoveryToken);
    expect(next.writeToken).not.toBe(writer.slice(7));
    await recover(recoveryToken).expect(401);
    await upload().expect(401);
    writer = 'Bearer ' + next.writeToken;
    await status().expect(401);
    receipt = 'Bearer ' + next.receiptToken;
    const snapshot = await status().expect(200).expect('Cache-Control', 'no-store');
    expect(snapshot.body.files).toHaveLength(1);
    expect(snapshot.body.manifest).toEqual(prefix ? manifestFixture : undefined);
    await request(server).delete(route).set(auth, receipt).expect(401);
    const restored = (await upload().expect(200)).body;
    await policy([restored.uuid], true).expect(204);
    await request(server).delete(prefix + '/upload/' + uuid + '/' + restored.uuid).set(auth, writer).expect(204);
    const ticket = { kind: 'receipt', mode, id: uuid };
    await request(server).post('/event-tickets').send(ticket).expect(401);
    await request(server).post('/event-tickets').set(auth, receipt).send(ticket).expect(201);
  });

  it('supports repeated reloads across a restart and keeps the transfer deadline', async () => {
    const deadline = (await status().expect(200)).body.expiresAt;
    const first = (await recover(recoveryToken).expect(200)).body;
    await app.close();
    await start();
    await recover(recoveryToken).expect(401);
    const next = (await recover(first.recoveryToken).expect(200)).body;
    receipt = 'Bearer ' + next.receiptToken;
    expect((await status().expect(200)).body.expiresAt).toBe(deadline);
    writer = 'Bearer ' + next.writeToken;
    await upload().expect(200);
  });

  it('validates delivery bodies, headers and selection limits before changing policy', async () => {
    await upload().set('X-Snap-Copy-Burn', '0').expect(400);
    const id = (await upload().expect(200)).body.uuid;
    await policy([], true).expect(400);
    await policy([id], true).set(auth, receipt).expect(401);
    await request(server).put(route + '/burn').set(auth, writer).send({ fileUuids: [id] }).expect(400);
    await policy([id, randomUUID()], true).expect(409);
    expect((await status().expect(200)).body.files[0].burn).toBe(false);
    const json = JSON.stringify({ fileUuids: [id, id], enabled: true }).padEnd(65536);
    const send = () => request(server).put(route + '/burn').set(auth, writer).type('json');
    await send().send(json + ' ').expect(413);
    await send().set('Content-Encoding', 'gzip').send(json).expect(415);
    await send().send(json).expect(204);
    expect((await status().expect(200)).body.files[0].burn).toBe(true);
    await request(server).post(route + '/recover').type('json')
      .send(JSON.stringify({ recoveryToken }).padEnd(1025)).expect(413);
    await request(server).post(claimUrl(id) + '/confirm').expect(401);
    await release(id, 'bad').expect(401);
  });

  it('publishes one revision per effective burn edit and rejects a claimed selection atomically', async () => {
    const first = (await upload().expect(200)).body.uuid;
    const second = (await upload().expect(200)).body.uuid;
    const delivery = app.get(TransferService)[mode].delivery;
    const listingScope = await delivery.eventScope('transfer', uuid);
    const receiptScope = await delivery.eventScope('receipt', uuid, receipt);
    await policy([first], true).expect(204);
    await policy([first], true).expect(204);
    expect([listingScope.revision, receiptScope.revision]).toEqual([1, 1]);
    const token = await read(first, true);
    await policy([first], false).expect(409);
    await policy([second, first], true).expect(409);
    expect((await status().expect(200)).body.files).toContainEqual(
      expect.objectContaining({ uuid: second, burn: false }),
    );
    await release(first, token).expect(204);
    await policy([first, second], true).expect(204);
    await policy([first, second], true).expect(204);
    expect([listingScope.revision, receiptScope.revision]).toEqual([2, 2]);
    expect((await status().expect(200)).body.files).toEqual([
      expect.objectContaining({ burn: true }), expect.objectContaining({ burn: true }),
    ]);
  });

  it('releases an exclusive claim when sender renewal fails before streaming', async () => {
    const id = (await upload().set('X-Snap-Copy-Burn', '1').expect(200)).body.uuid;
    vi.spyOn(app.get(FileMetadataStore), 'commit').mockRejectedValueOnce(new ServiceUnavailableException());
    await download(id).set(auth, writer).expect(503);
    const token = await read(id, true);
    await confirm(id, token).expect(200, { burned: true });
  });

  it('removes published previews and releases storage exactly once on burn', async () => {
    const name = prefix ? randomBytes(48).toString('base64url') : 'photo.png';
    const initial = app.get(TransferService).limits.budget.used;
    const send = request(server).post(prefix + '/upload/' + uuid)
      .set(auth, writer).set('X-Snap-Copy-Burn', '1');
    if (prefix) {
      send.attach('file', randomBytes(64), name).attach('thumbnail', randomBytes(54), name);
    } else {
      send.attach('file', await png(), name);
    }
    const { body } = await send.expect(200);
    const previews = [body.thumbnailUrl];
    if (!prefix) {
      previews.push(body.thumbnailLargeUrl);
    }
    for (const path of previews) {
      await request(server).get(path).expect(200);
    }
    const token = await read(body.uuid, true);
    const manager = app.get(TransferService)[mode];
    const transfer = manager.storage.transfers.get(uuid)!;
    const find = vi.spyOn(app.get(FileMetadataStore), 'find');
    await confirm(body.uuid, token).expect(200, { burned: true });
    await confirm(body.uuid, token).expect(200, { burned: true });
    expect(find).not.toHaveBeenCalled();
    expect(transfer.count).toBe(0);
    expect(transfer.bytes).toBe(initial);
    expect(manager.storage.budget.used).toBe(initial);
    expect(await readdir(join(root, mode, uuid))).toEqual([]);
    expect(await readdir(transfer.thumbs)).toEqual([]);
    for (const path of previews) {
      await request(server).get(path).expect(404);
    }
  });

  it('protects all originals and consumes only a streamed, acknowledged file', async () => {
    const protectedFile = (await upload().set('X-Snap-Copy-Burn', '1').expect(200)).body;
    const ordinary = (await upload().expect(200)).body;
    expect(protectedFile.burn).toBe(true);
    expect(ordinary.burn).toBe(false);
    const id = protectedFile.uuid;
    const other = ordinary.uuid;
    expect((await status()).body.files).toEqual(expect.arrayContaining([protectedFile, ordinary]));
    const original = listing + '/' + id;
    await request(server).post(claimUrl(id)).expect(404);
    await request(server).head(original).expect(400);
    await download(id).set('Range', 'bytes=0-2').expect(400);
    await policy([id, other], true).expect(204);
    await policy([other], false).expect(204);
    const claimToken = await read(id, true);
    await download(id).expect(409);
    await policy([other, id], false).expect(409);
    await download(id).set(header, claimToken).expect(400);
    await confirm(other, claimToken).expect(409);
    await release(id, claimToken).expect(204);
    await confirm(id, claimToken).expect(409);
    const token = await read(id, true);
    expect(token).not.toBe(claimToken);
    expect((await status()).body.receipts).toEqual([]);
    await confirm(id, token).expect(200, { burned: true });
    await app.close();
    await start();
    await confirm(id, token).expect(200, { burned: true });
    await request(server).get(original).expect(404);
    await request(server).get(prefix + '/thumbnail/' + uuid + '/' + id).expect(404);
    const visible = (await request(server).get(listing).expect(200)).body;
    expect(visible.files.map((file: { uuid: string }) => file.uuid)).toEqual([other]);
    expect(visible.receipts).toBe(true);
    expect(visible.files[0].burn).toBe(false);
    expect((await status()).body.receipts).toEqual([
      { uuid: id, burned: true, savedAt: expect.any(String) },
    ]);
    await request(server).get(listing + '/' + other).expect(200);
  });

  it('rejects early confirmation and releases the claim when the reader disconnects', async () => {
    // Leave the body unread so the stream cannot drain into the socket buffer.
    const { body } = await request(server).post(prefix + '/upload/' + uuid).set(auth, writer)
      .set('X-Snap-Copy-Burn', '1')
      .attach('file', Buffer.alloc(12 * 1024 * 1024), randomBytes(48).toString('base64url')).expect(200);
    const id = body.uuid;
    const url = await app.getUrl() + listing + '/' + id;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(url, resolve).once('error', reject);
    });
    try {
      expect(response.statusCode).toBe(200);
      const token = String(response.headers['x-snap-copy-claim']);
      await confirm(id, token).expect(409);
      await release(id, token).expect(409);
      await download(id).expect(409);
    } finally {
      response.destroy();
    }
    await vi.waitFor(() => {
      expect(withDatabase(db => db.prepare('SELECT 1 FROM delivery_claims WHERE file_uuid = ?').get(id))).toBeUndefined();
    });
    expect((await status()).body.receipts).toEqual([]);
    await policy([id], false).expect(204);
  });

  it('stores only digests and rejects the link after transfer deletion', async () => {
    const data = withDatabase(db => db.prepare('SELECT delivery_json, token_digest FROM transfers WHERE uuid = ?').get(uuid)!);
    const record = JSON.parse(String(data['delivery_json']));
    expect(record).toEqual({
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      recoveryDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    for (const secret of [recoveryToken, writer.slice(7), receipt.slice(7)]) {
      expect(JSON.stringify(data)).not.toContain(secret);
    }
    await request(server).delete(route).set(auth, writer).expect(204);
    await recover(recoveryToken).expect(401);
  });

  it('keeps a sent claim across restart but only while the file is available', async () => {
    const id = (await upload().set('X-Snap-Copy-Burn', '1').expect(200)).body.uuid;
    const token = await read(id, true);
    await app.close();
    await start();
    await download(id).expect(409);
    withDatabase(db => db.prepare('UPDATE files SET created_at = 1, expires_at = 2 WHERE uuid = ?').run(id));
    await confirm(id, token).expect(409);
    expect((await status()).body.receipts).toEqual([]);
  });

  it('frees abandoned streams on restart while keeping completed downloads confirmable', async () => {
    const first = (await upload().set('X-Snap-Copy-Burn', '1').expect(200)).body.uuid;
    const next = (await upload().set('X-Snap-Copy-Burn', '1').expect(200)).body.uuid;
    const saved = await read(first, true);
    const abandoned = await read(next, true);
    await app.close();
    withDatabase(db => db.prepare(`UPDATE delivery_claims SET stage = 'streaming' WHERE file_uuid = ?`).run(next));
    await start();
    await confirm(first, saved).expect(200, { burned: true });
    await confirm(next, abandoned).expect(409);
    await read(next, true);
  });

  it('refuses stale acknowledgements after a replacement', async () => {
    const name = randomBytes(48).toString('base64url');
    const id = (await upload(name).set('X-Snap-Copy-Burn', '1').expect(200)).body.uuid;
    const token = await read(id, true);
    const replacement = (await upload(name).expect(200)).body.uuid;
    expect(replacement).not.toBe(id);
    await confirm(id, token).expect(409);
    await request(server).get(listing + '/' + replacement).expect(200);
    expect((await status()).body.receipts).toEqual([]);
  });

  if (!prefix) {
    it('confirms an empty Standard file only after the full GET', async () => {
      const { body } = await request(server).post('/upload/' + uuid).set(auth, writer)
        .set('X-Snap-Copy-Burn', '1').attach('file', Buffer.alloc(0), 'empty.txt').expect(200);
      const claimToken = await read(body.uuid, true);
      await confirm(body.uuid, claimToken).expect(200, { burned: true });
    });
  }

  it('counts only unconfirmed downloads against the eight ordinary claim slots', async () => {
    const id = (await upload().expect(200)).body.uuid;
    const tokens = await Promise.all(Array.from({ length: 8 }, () => read(id)));
    expect(new Set(tokens).size).toBe(8);
    await download(id).expect(409);
    await confirm(id, tokens[0]).expect(200);
    await confirm(id, tokens[1]).expect(200);
    await read(id);
    await read(id);
    await download(id).expect(409);
    await release(id, tokens[2]).expect(204);
    await read(id);
  });

  it('records ordinary transfer once and leaves it available', async () => {
    const id = (await upload().expect(200)).body.uuid;
    const url = listing + '/' + id;
    const head = await request(server).head(url).expect(200);
    expect(head.headers['x-snap-copy-claim']).toBeUndefined();
    const token = await read(id);
    expect((await status()).body.receipts).toEqual([]);
    await confirm(id, token).expect(200, { burned: false });
    await confirm(id, token).expect(200, { burned: false });
    const again = await read(id);
    expect(again).not.toBe(token);
    await confirm(id, again).expect(200, { burned: false });
    await release(id, again).expect(409);
    await confirm(id, again).expect(200, { burned: false });
    await policy([id], true).expect(409);
    expect((await status()).body.receipts).toHaveLength(1);
    await request(server).get(url).expect(200);
  });
});
