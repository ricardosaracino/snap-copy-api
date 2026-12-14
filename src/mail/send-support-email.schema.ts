import { z } from 'zod';

export const sendSupportEmailSchema = z.object({
  from: z.string().trim().pipe(z.email()),
  subject: z.string().trim().min(1),

  body: z.string().refine((value) => value.trim().length > 0, {
    message: 'Must contain non-whitespace text',
  }),
});

export type SendSupportEmail = z.infer<typeof sendSupportEmailSchema>;

export interface SendSupportEmailResponse {
  sent: true;
}
