import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import crypto from 'node:crypto';

(async () => {
  let base = process.env.DATABASE_URL!;
  const pm = base.match(/pooler\.supabase\.com:(\d+)/);
  if (pm && pm[1] === '5432') base = base.replace('pooler.supabase.com:5432', 'pooler.supabase.com:6543');
  const sep = base.includes('?') ? '&' : '?';
  const params = ['uselibpqcompat=true'];
  if (!/[?&]sslmode=/.test(base)) params.push('sslmode=require');
  if (/pooler\.supabase\.com:6543/.test(base)) params.push('pgbouncer=true');
  const pool = new Pool({ connectionString: `${base}${sep}${params.join('&')}` });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

  const u = await prisma.user.findFirst({ where: { isAdmin: true }, select: { id: true, email: true, status: true } });
  if (!u) { console.log('NO ADMIN'); process.exit(1); }

  /* Real logins stamp saveLoginInfo on the UserSecurity row; without it this
     dev session would be idle-capped to 1h and rotation would kill the family. */
  await prisma.userSecurity.upsert({
    where: { userId: u.id },
    update: { saveLoginInfo: true },
    create: { userId: u.id, saveLoginInfo: true },
  });

  const maxAge = Number(process.env.REFRESH_COOKIE_MAX_AGE || 30 * 86400);
  const expiresAt = new Date(Date.now() + maxAge * 1000);
  const refreshToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
  const sess = await prisma.userSession.create({
    data: { userId: u.id, userAgent: 'console-dev', ipAddress: '127.0.0.1', tokenHash, expiresAt },
    select: { id: true } });

  const { signToken } = await import('@/features/auth/jwt');
  /* The guard requires sub+sid (see verifyToken); an adminRole claim is ignored —
     permissions resolve from the user's staff role at request time. */
  const token = await signToken(u.id, sess.id);
  console.log(JSON.stringify({ ...u, token, sessionId: sess.id, refreshToken }));
  process.exit(0);
})().catch((e) => { console.error(String(e?.message||e).slice(0,400)); process.exit(1); });
