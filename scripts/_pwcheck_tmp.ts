import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
(async () => {
  const base = process.env.DATABASE_URL!;
  const pool = new Pool({ connectionString: base.includes('uselibpqcompat') ? base : base + '&uselibpqcompat=true' });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    await prisma.user.update({ where: { id: '1005d8d1-523f-4f4d-9e72-54ca587756bb' }, data: { passwordHash: '$argon2id$v=19$m=65539,t=1,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } });
    console.log('update ok');
  } catch (e: any) {
    console.log('update FAIL:', String(e?.message).replace(/\s+/g,' ').slice(0, 300));
    const m = e?.meta; if (m) console.log('meta:', JSON.stringify(m).slice(0, 300));
  }
  process.exit(0);
})().catch(e=>{console.error(String(e?.message||e).slice(0,200));process.exit(1);});
