import { Controller, Get, Res } from '@nestjs/common';
import type { Response as ExpressResponse } from 'express';
import { getPrismaClient } from '@/infrastructure/db/prisma';
import { getCachedRedisClient, checkRedisHealth } from '@/infrastructure/db/redis';

/* Phase 0 vertical slice: prove Nest DI + Prisma (pg Pool) + Redis HTTP transport
 * run under Node/Vercel. We reuse the same primitives as features/observability/health
 * but await getPrismaClient() instead of the eagerly-exported `prisma` singleton —
 * that export is populated by an async init and can be undefined at first call
 * outside Next's module graph (a lazy-init race). Redis uses the existing HTTP
 * (Upstash REST) client; when REDIS_URL/ioredis is unavailable locally this reports
 * not-configured rather than erroring. */
let cache: { body: any; ts: number } | null = null;
const TTL = 15_000;

@Controller('api')
export class HealthController {
  @Get('health')
  async health(@Res() res: ExpressResponse): Promise<void> {
    const send = (body: any, status = 200) => {
      res.status(status).type('application/json').send(JSON.stringify(body));
    };
    if (cache && Date.now() - cache.ts < TTL) return send(cache.body);

    const checks: Record<string, any> = {};
    let healthy = true;

    try {
      const prisma = await getPrismaClient();
      await prisma.$queryRaw`SELECT 1`;
      checks.database = { status: 'ok' };
    } catch (e: any) {
      console.error('[HEALTH] Database check failed:', e?.code || '', e?.message || e);
      checks.database = { status: 'error', code: typeof e?.code === 'string' ? e.code : undefined };
      healthy = false;
    }

    const redisUrl = process.env.REDIS_URL;
    if (redisUrl) {
      try {
        const r = getCachedRedisClient('health', { url: redisUrl, enableKeepAlive: true, keepAliveInterval: 25_000 });
        const rh = await checkRedisHealth(r);
        checks.redis = { status: rh.ok ? 'ok' : 'error' };
        if (!rh.ok) healthy = false;
      } catch {
        checks.redis = { status: 'error' };
        healthy = false;
      }
    } else {
      checks.redis = { status: 'not-configured' };
    }

    const body = { status: healthy ? 'healthy' : 'degraded', timestamp: new Date().toISOString(), checks };
    cache = { body, ts: Date.now() };
    send(body);
  }
}
