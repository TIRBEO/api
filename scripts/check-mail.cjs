const { readFileSync } = require('fs');
let url = (readFileSync('.env.local', 'utf8').match(/^DATABASE_URL=(.+)$/m) || [])[1];
url = url.trim().replace(/^['"'']|['"'']$/g, '');
const u = new URL(url.replace(/^postgres:\/\//, 'postgresql://'));
(async () => {
  const { Client } = require('pg');
  const c = new Client({
    host: u.hostname, port: u.port, user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password), database: u.pathname.replace(/^\//, ''),
    ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15000
  });
  await c.connect();
  const r = await c.query("SELECT template_slug, status, payload->>'fromEmail' f, created_at FROM email_jobs ORDER BY created_at DESC LIMIT 10");
  for (const x of r.rows) console.log(' -', x.created_at.toISOString().slice(0, 16), x.template_slug, x.status, '| from:', x.f);
  await c.end();
})().catch((e) => { console.error(e.message); process.exit(1); });