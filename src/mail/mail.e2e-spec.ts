import { type INestApplication, Logger } from '@nestjs/common';
import type { MailtrapClient } from 'mailtrap';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import request from 'supertest';
import { createTestApp } from '../../test/create-test-app.js';

describe('MailController (e2e)', () => {
  let app: INestApplication;
  let directory: string;
  const send = vi.fn<MailtrapClient['send']>();
  const input = {
    from: 'user@example.com',
    subject: 'Upload issue',
    body: 'Please help with my upload.',
  };

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'snap-copy-mail-test-'));
    app = await createTestApp({ UPLOAD_DIR: directory }, send);
  });

  beforeEach(() => {
    send
      .mockReset()
      .mockResolvedValue({ success: true, message_ids: ['test-message-id'] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    expect(dirname(directory)).toBe(resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });

  function sentMail() {
    expect(send).toHaveBeenCalledOnce();
    const [mail] = send.mock.calls[0];
    assert('subject' in mail);
    assert('html' in mail && typeof mail.html === 'string');
    assert('text' in mail && typeof mail.text === 'string');
    return { ...mail, html: mail.html, text: mail.text };
  }

  it('sends a support email with fixed headers and the submitted Reply-To', async () => {
    await request(app.getHttpServer())
      .post('/mail')
      .send({
        ...input,
        from: ` ${input.from} `,
        subject: ` ${input.subject} `,
        to: 'other@example.com',
        cc: 'other@example.com',
        bcc: 'other@example.com',
        replyTo: 'other@example.com',
      })
      .expect(200, { sent: true });

    const mail = sentMail();
    expect(mail).toEqual({
      from: { email: 'notifications@example.com' },
      to: [{ email: 'support@example.com' }],
      reply_to: { email: input.from },
      subject: 'Snap Copy support request',
      html: expect.any(String),
      text: `From: ${input.from}\nSubject: ${input.subject}\n\n${input.body}`,
    });
    expect(mail.html).toContain('font-family: Arial, Helvetica, sans-serif;');
    expect(mail.html).toContain(`<strong>From:</strong> ${input.from}`);
    expect(mail.html).toContain(`<strong>Subject:</strong> ${input.subject}`);
    expect(mail.html.indexOf('<strong>Subject:</strong>')).toBeLessThan(
      mail.html.indexOf(input.body),
    );
  });

  it('escapes submitted HTML and preserves whitespace and line breaks', async () => {
    // language=TEXT
    const subject = '<img src="x" onerror="alert(1)"> & support';
    const body =
      '  First line\r\n\r\n<script>alert("x")</script> & \'text\'\rLast\n  ';
    await request(app.getHttpServer())
      .post('/mail')
      .send({ ...input, subject, body })
      .expect(200, { sent: true });

    const mail = sentMail();
    expect(mail.subject).toBe('Snap Copy support request');
    expect(mail.html).toContain(
      '&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt; &amp; support',
    );
    expect(mail.html.replace(/<br\s*\/?>/g, '\n')).toContain(
      '  First line\n\n&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;text&#39;\nLast\n  ',
    );
    expect(mail.html).not.toMatch(/<script|<img/i);
    expect(mail.text).toBe(
      `From: ${input.from}\nSubject: ${subject}\n\n${body}`,
    );
  });

  it.each(['from', 'subject', 'body'] as const)(
    'rejects missing, null, non-string, and blank %s',
    async (field) => {
      for (const value of [undefined, null, 42, '', ' \t\r\n ']) {
        const response = await request(app.getHttpServer())
          .post('/mail')
          .send({ ...input, [field]: value })
          .expect(400);

        expect(response.body).toMatchObject({
          statusCode: 400,
          error: 'Bad Request',
          message: expect.stringContaining(field),
        });
      }
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    'not-an-email',
    'first@example.com,second@example.com',
    'user@example.com\r\nBcc: other@example.com',
    ['user@example.com'],
  ])('rejects a from value that is not one email address: %s', async (from) => {
    await request(app.getHttpServer())
      .post('/mail')
      .send({ ...input, from })
      .expect(400);
    expect(send).not.toHaveBeenCalled();
  });

  it('returns all Zod validation issues and their field paths in one message', async () => {
    await request(app.getHttpServer())
      .post('/mail')
      .send({ ...input, from: 'invalid', body: ' ' })
      .expect(400, {
        statusCode: 400,
        error: 'Bad Request',
        message: [
          '✖ Invalid email address',
          '  → at from',
          '✖ Must contain non-whitespace text',
          '  → at body',
        ].join('\n'),
      });
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a non-object request body', async () => {
    const response = await request(app.getHttpServer())
      .post('/mail')
      .send([])
      .expect(400);
    expect(response.body.message).toEqual(expect.any(String));
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    {
      failure: 'provider rejection',
      cause: { response: { status: 503 } },
      code: 503,
    },
    {
      failure: 'network timeout',
      cause: { code: 'ETIMEDOUT' },
      code: undefined,
    },
  ])(
    'returns a generic 502 after a single $failure',
    async ({ cause, code }) => {
      const log = vi
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => {
        });
      send.mockRejectedValueOnce(
        new Error('Private provider detail', {
          cause: {
            ...cause,
            config: {
              headers: { Authorization: 'Bearer private-mailtrap-token' },
              data: 'Private submitted body',
            },
          },
        }),
      );

      await request(app.getHttpServer()).post('/mail').send(input).expect(502, {
        statusCode: 502,
        message: 'Unable to send support email',
        error: 'Bad Gateway',
      });

      expect(send).toHaveBeenCalledTimes(1);
      expect(log.mock.calls).toEqual([
        ['Support email delivery failed', { code }],
      ]);
    },
  );
});
