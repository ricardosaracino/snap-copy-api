import { z } from 'zod';
import { mailEnvironmentSchema } from './mail/mail.config.js';

export const appEnvironmentSchema = mailEnvironmentSchema.extend({
  PORT: z.string().trim().regex(/^\d+$/).transform(Number).pipe(z.int().max(65535)).default(3000),
});
