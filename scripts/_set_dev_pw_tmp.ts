
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';

(async () => {
  const base = process.env.DATABASE_URL!;
  const pool = new Pool({ connectionString: base.includes('uselibpqcompat') ? base : base + '&uselibpqcompat=true' });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const { hashPassword } = await import('@/features/auth/password');
  const hash = await hashPassword(process.env.DEV_ADMIN_PASSWORD || 'ConsoleDev!42');
  const r = await prisma.user.update({ where: { id: '1005d8d1-523f-4f4d-9e72-54ca587756bb' }, data: { passwordHash: hash } });
  console.log('updated', r.email);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
