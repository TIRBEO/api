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
  // Check ALL rows, not just top 10
  const r = await c.query("SELECT template_slug, status, payload->>'fromEmail' f, provider, created_at FROM email_jobs ORDER BY created_at DESC");
  console.log('Total rows:', r.rows.length);
  for (const x of r.rows) {
    const match = x.template_slug === 'notification_digest' || x.template_slug === 'weekly_summary';
    if (match) console.log('MATCH -', x.created_at.toISOString().slice(0, 16), x.template_slug, x.status, '| from:', x.f, '| provider:', x.payload ? (x.payload.provider || 'none') : 'none');
  }
  // Also check deliveries
  const d = await c.query("SELECT template_slug, provider, fromEmail, created_at FROM email_deliveries ORDER BY created_at DESC LIMIT 20");
  console.log('Deliveries rows:', d.rows.length);
  for (const x of d.rows) {
    const match = x.template_slug === 'notification_digest' || x.template_slug === 'weekly_summary';
    if (match) console.log('DELIV MATCH -', x.created_at.toISOString().slice(0, 16), x.template_slug, x.provider, '| from:', x.fromEmail);
  }
  await c.end();
})().catch((e) => { console.error(e.message); process.exit(1); });