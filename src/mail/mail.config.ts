import { z } from 'zod';

export const emailAddress = z.string().trim().pipe(z.email());

export const mailEnvironmentSchema = z.looseObject({
  MAILTRAP_API_TOKEN: z.string().trim().min(1),

  MAIL_FROM: emailAddress,
  MAIL_TO: emailAddress,

  MAIL_SUBJECT: z
    .string()
    .regex(/^[^\r\n\0]+$/, 'Must be a single line without NUL characters')
    .trim()
    .min(1)
    .default('Snap Copy support request'),
});
