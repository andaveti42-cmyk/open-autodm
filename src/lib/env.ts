/**
 * Server-side environment validation.
 *
 * Fail loudly: any server module that needs env vars imports from here.
 * The first access throws a clear error listing every missing/invalid var
 * instead of failing mysteriously deep inside a request.
 *
 * NEXT_PUBLIC_* vars are validated separately (they are inlined at build
 * time and must be read as literal property accesses).
 */

import { z } from 'zod';

const serverEnvSchema = z.object({
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20, 'SUPABASE_SERVICE_ROLE_KEY is required'),
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, 'TOKEN_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)'),
  CRON_SECRET: z.string().min(16, 'CRON_SECRET must be at least 16 characters'),
});

const publicEnvSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z.string().url('NEXT_PUBLIC_SUPABASE_URL must be a valid URL'),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(20, 'NEXT_PUBLIC_SUPABASE_ANON_KEY is required'),
  NEXT_PUBLIC_APP_URL: z.string().url('NEXT_PUBLIC_APP_URL must be a valid URL (no trailing slash)').optional(),
});

type ServerEnv = z.infer<typeof serverEnvSchema> & z.infer<typeof publicEnvSchema>;

let cached: ServerEnv | null = null;

export function getEnv(): ServerEnv {
  if (cached) return cached;

  const serverResult = serverEnvSchema.safeParse({
    SUPABASE_SERVICE_ROLE_KEY: process.env['SUPABASE_SERVICE_ROLE_KEY'],
    TOKEN_ENCRYPTION_KEY: process.env['TOKEN_ENCRYPTION_KEY'],
    CRON_SECRET: process.env['CRON_SECRET'],
  });

  const publicResult = publicEnvSchema.safeParse({
    NEXT_PUBLIC_SUPABASE_URL: process.env['NEXT_PUBLIC_SUPABASE_URL'],
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env['NEXT_PUBLIC_SUPABASE_ANON_KEY'],
    NEXT_PUBLIC_APP_URL: process.env['NEXT_PUBLIC_APP_URL']?.trim() || undefined,
  });

  const issues: string[] = [];
  if (!serverResult.success) {
    issues.push(...serverResult.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  if (!publicResult.success) {
    issues.push(...publicResult.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  if (issues.length > 0) {
    throw new Error(
      `[open-autoDM] Invalid or missing environment variables:\n  - ${issues.join('\n  - ')}\n` +
        'See .env.example for the full list and how to generate each value.'
    );
  }

  cached = { ...serverResult.data!, ...publicResult.data! } as ServerEnv;
  return cached;
}

// Never construct OAuth callbacks from forwarded host headers.
export function getAppUrl(request?: Request): string {
  const productionHost = process.env.VERCEL_ENV === 'production'
    ? process.env.VERCEL_PROJECT_PRODUCTION_URL : undefined;
  const configured = process.env['NEXT_PUBLIC_APP_URL']?.trim() ||
    (productionHost ? 'https://' + productionHost : undefined);
  const url = new URL(configured || request?.url || '');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!configured && !local) || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || (configured && (url.pathname !== '/' || url.search || url.hash))) {
    throw new Error('Configure NEXT_PUBLIC_APP_URL as the HTTPS site origin');
  }
  return url.origin;
}
