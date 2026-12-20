import { z } from 'zod';

export const mailEnvironmentSchema = z.looseObject({
  MAILTRAP_API_TOKEN: z.string().trim().min(1),

  MAIL_FROM: z.string().trim().pipe(z.email()),
  MAIL_TO: z.string().trim().pipe(z.email()),

  MAIL_SUBJECT: z
    .string()
    .regex(/^[^\r\n\0]+$/, 'Must be a single line without NUL characters')
    .trim()
    .min(1)
    .default('Snap Copy support request'),
});
