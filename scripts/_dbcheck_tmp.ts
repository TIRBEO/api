import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
(async () => {
  const base = process.env.DATABASE_URL!;
  const pool = new Pool({ connectionString: base.includes('uselibpqcompat') ? base : base + '&uselibpqcompat=true' });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const u = await prisma.user.findFirst({ where: { id: '1005d8d1-523f-4f4d-9e72-54ca587756bb' }, select: { email: true, status: true } });
  console.log('user:', JSON.stringify(u));
  try {
    const sec = await prisma.userSecurity.findFirst({ select: { userId: true } });
    console.log('userSecurity ok:', !!sec);
  } catch (e: any) { console.log('userSecurity FAIL:', String(e?.message).slice(0, 120)); }
  const tables = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1");
  console.log('tables:', tables.rows.map((r: any) => r.table_name).join(','));
  process.exit(0);
})().catch(e=>{console.error(String(e?.message||e).slice(0,300));process.exit(1);});
