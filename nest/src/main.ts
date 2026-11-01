import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

/* Standalone bootstrap for the Phase 0 spike. In production this becomes a Vercel
 * serverless handler; here we boot a normal Express listener so `tsx` can run it
 * locally and we can curl /api/health to prove the stack works under Nest on Node. */
async function main() {
  const app = await NestFactory.create(AppModule, { cors: true });
  app.setGlobalPrefix('');
  const port = Number(process.env.NEST_PORT || 3210);
  await app.listen(port);
  console.log(`[nest] listening on http://localhost:${port}/api/health`);
}

main().catch((err) => {
  console.error('[nest] failed to start', err);
  process.exit(1);
});
