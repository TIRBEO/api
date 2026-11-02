import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
(async () => {
  const base = process.env.DATABASE_URL!;
  const pool = new Pool({ connectionString: base.includes('uselibpqcompat') ? base : base + '&uselibpqcompat=true' });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  // touch every model the console reads — surfaces schema drift fast
  const models = ['user','userSecurity','userSession','userProfile','staffRole','userAppeal','userRestriction','blocklist','securityEvent','activityEvent','notification','emailTemplate','emailConfig','emailDelivery','announcement','passkey','pushSubscription','userDevice','userLogin','verificationLimit','rateLimitWindow','orgUnit','appConfig'];
  for (const m of models) {
    try { await (prisma as any)[m].count(); console.log('ok', m); }
    catch (e: any) { const msg = String(e?.meta?.driverAdapterError?.cause?.originalMessage ?? e?.message); console.log('FAIL', m, msg.slice(0, 90)); }
  }
  process.exit(0);
})().catch(e=>{console.error(String(e?.message||e).slice(0,200));process.exit(1);});
