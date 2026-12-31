/**
 * Lightweight structured logger.
 *
 * JSON-line output that both Vercel and Cloudflare log viewers parse natively.
 * Never log tokens, secrets, or full webhook bodies.
 */

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug: (ctx: Record<string, unknown>, msg: string) => void;
  info: (ctx: Record<string, unknown>, msg: string) => void;
  warn: (ctx: Record<string, unknown>, msg: string) => void;
  error: (ctx: Record<string, unknown>, msg: string) => void;
}

function emit(level: LogLevel, scope: string, ctx: Record<string, unknown>, msg: string): void {
  const line = JSON.stringify({
    level,
    scope,
    msg,
    time: new Date().toISOString(),
    ...sanitize(ctx),
  });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

// Only operational counters and known categories may leave the process.
function sanitize(ctx: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key,value] of Object.entries(ctx)) {
    if (/^(status|attempt|attempts|claimed|done|failed|rescheduled|interrupted|count|responseIndex|responseCount|sessionStep)$/.test(key)
        && typeof value === 'number' && Number.isFinite(value)) out[key]=value;
    if (key==='err' && value) out.error=true;
    if (key==='faults' && Array.isArray(value)) out.faultCount=value.length;
  }
  return out;
}

export function createLogger(scope: string): Logger {
  return {
    debug: (ctx, msg) => emit('debug', scope, ctx, msg),
    info: (ctx, msg) => emit('info', scope, ctx, msg),
    warn: (ctx, msg) => emit('warn', scope, ctx, msg),
    error: (ctx, msg) => emit('error', scope, ctx, msg),
  };
}
