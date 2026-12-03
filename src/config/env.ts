import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test'])
    .default('development'),

  PORT: z.coerce.number().default(3000),

  DATABASE_URL: z.string().min(1),

  DATABASE_SSL: z.enum(['true', 'false']).optional(),
  DATABASE_SSL_REJECT_UNAUTHORIZED: z.enum(['true', 'false']).default('true'),

  FRONTEND_ORIGIN: z.string().url(),

  SESSION_TTL_HOURS: z.coerce.number().default(12)
});

const parsedEnv = envSchema.parse(process.env);

export const env = {
  ...parsedEnv,
  DATABASE_SSL: parsedEnv.DATABASE_SSL === undefined
    ? parsedEnv.NODE_ENV === 'production'
    : parsedEnv.DATABASE_SSL === 'true',
  DATABASE_SSL_REJECT_UNAUTHORIZED: parsedEnv.DATABASE_SSL_REJECT_UNAUTHORIZED === 'true'
};