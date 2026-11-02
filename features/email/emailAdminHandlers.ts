import { NextRequest, NextResponse } from 'next/server';
import { getSupportThreadUrl } from '@/config/app-urls';
import { prisma } from '@/infrastructure/db/prisma';
import { requirePermission } from '@/features/auth/http-guards';
import { sendEmail, sendTemplateEmail } from '@/features/email/email';
import { EMAIL_CACHE_KEYS, invalidateConfigCache, invalidateEmailTemplate } from '@/features/email/emailCache';
import { z } from 'zod';

// The email_settings table is gone — admin config now lives in the
// app_config row keyed 'email.config' (JSON), same source email.ts reads.
const EMAIL_CONFIG_KEY = 'email.config';

async function readEmailConfig(): Promise<Record<string, any>> {
  const row = await prisma.appConfig.findUnique({ where: { key: EMAIL_CONFIG_KEY } }).catch(() => null);
  return row && typeof row.value === 'object' && row.value !== null ? row.value as Record<string, any> : {};
}

// GET /api/email/config — get current email config
export async function emailConfigHandler(request: NextRequest) {
  try {
    const session = await requirePermission(request, request.method === 'GET' ? 'email.read' : 'email.configure');
    if (session instanceof NextResponse) return session;

    if (request.method === 'GET') {
      const config = await readEmailConfig();
      if (!Object.keys(config).length) return NextResponse.json({ provider: 'resend', enabled: false, fromEmail: 'noreply@tirbeo.com', fromName: 'Tirbeo' });
      const { apiKey, smtpPass, resendApiKey, ...safeConfig } = config;
      return NextResponse.json({
        ...safeConfig,
        apiKey: apiKey ? '••••' + String(apiKey).slice(-4) : null,
        resendApiKey: resendApiKey ? '••••' + String(resendApiKey).slice(-4) : null,
        smtpPass: smtpPass ? '••••' : null,
      });
    }

    if (request.method === 'PATCH') {
      const body: any = await request.json();
      const schema = z.object({
        provider: z.enum(['resend', 'smtp']).optional(),
        resendApiKey: z.string().optional(),
        resendDomain: z.string().optional(),
        smtpHost: z.string().optional(),
        smtpPort: z.number().optional(),
        smtpUser: z.string().optional(),
        smtpPass: z.string().optional(),
        defaultFromEmail: z.string().email().optional(),
        defaultFromName: z.string().optional(),
        welcomeFromEmail: z.string().email().optional().nullable(),
        welcomeFromName: z.string().optional().nullable(),
        otpFromEmail: z.string().email().optional().nullable(),
        otpFromName: z.string().optional().nullable(),
        resetFromEmail: z.string().email().optional().nullable(),
        resetFromName: z.string().optional().nullable(),
        notifyFromEmail: z.string().email().optional().nullable(),
        notifyFromName: z.string().optional().nullable(),
        alertFromEmail: z.string().email().optional().nullable(),
        alertFromName: z.string().optional().nullable(),
        customDomain: z.string().optional().nullable(),
        dkimEnabled: z.boolean().optional(),
        enabled: z.boolean().optional(),
      });
      const parsed = schema.safeParse(body);
      if (!parsed.success) return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });

      const merged = { ...(await readEmailConfig()), ...parsed.data };
      const row = await prisma.appConfig.upsert({
        where: { key: EMAIL_CONFIG_KEY },
        update: { value: merged },
        create: { key: EMAIL_CONFIG_KEY, value: merged, description: 'Email provider + sender configuration' },
      });
      // The held config is this process's copy of the row that just changed.
      invalidateConfigCache(EMAIL_CACHE_KEYS.config);
      // Never echo plaintext secrets back — mask exactly like the GET branch.
      const { apiKey: patchedKey, smtpPass: patchedPass, resendApiKey: patchedResend, ...patchedSafe } = (row.value as Record<string, any>) || {};
      return NextResponse.json({
        ...patchedSafe,
        apiKey: patchedKey ? '••••' + String(patchedKey).slice(-4) : null,
        resendApiKey: patchedResend ? '••••' + String(patchedResend).slice(-4) : null,
        smtpPass: patchedPass ? '••••' : null,
      }, { status: 200 });
    }

    return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
  } catch (err: any) {
    console.error('[EMAIL CONFIG]', err?.message || err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// The admin UI was built against { name, htmlBody } — keep that shape on the
// wire while the table uses slug/html.
function templateForUi(t: any) {
  if (!t) return t;
  return { ...t, name: t.slug, htmlBody: t.html };
}

// GET /api/email/templates — list all templates
// POST /api/email/templates — create new template
export async function emailTemplatesHandler(request: NextRequest) {
  try {
    const session = await requirePermission(request, request.method === 'GET' ? 'email.read' : 'email.configure');
    if (session instanceof NextResponse) return session;

    if (request.method === 'GET') {
      const templates = await prisma.emailTemplate.findMany({ orderBy: { createdAt: 'asc' } });
      return NextResponse.json(templates.map(templateForUi));
    }

    if (request.method === 'POST') {
      const body: any = await request.json();
      const schema = z.object({
        name: z.string().min(1),
        label: z.string().min(1),
        subject: z.string().min(1),
        htmlBody: z.string().min(1),
        variables: z.any().optional(),
        fromEmail: z.string().email().optional(),
        fromName: z.string().optional(),
      });
      const parsed = schema.safeParse(body);
      if (!parsed.success) return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });

      const slug = parsed.data.name.trim().toLowerCase();
      const existing = await prisma.emailTemplate.findUnique({ where: { slug } });
      if (existing) return NextResponse.json({ error: 'Template name already exists' }, { status: 409 });

      const template = await prisma.emailTemplate.create({
        data: {
          slug,
          label: parsed.data.label,
          subject: parsed.data.subject,
          html: parsed.data.htmlBody,
          variables: (parsed.data.variables ?? []) as any,
        },
      });
      await invalidateEmailTemplate(slug);
      return NextResponse.json(templateForUi(template), { status: 201 });
    }

    return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
  } catch (err: any) {
    console.error('[EMAIL TEMPLATES]', err?.message || err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// POST /api/email/test — send a test email
export async function emailTestHandler(request: NextRequest) {
  try {
    const session = await requirePermission(request, 'email.configure');
    if (session instanceof NextResponse) return session;

    const body: any = await request.json();
    const schema = z.object({
      to: z.string().email(),
      templateName: z.string().optional(),
    });
    const parsed = schema.safeParse(body);
    if (!parsed.success) return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });

    const config = await readEmailConfig();
    const hasDbConfig = !!Object.keys(config).length;
    const diagnostics = {
      hasDbConfig,
      dbEnabled: config?.enabled ?? null,
      dbApiKey: config?.resendApiKey ? '••••' + String(config.resendApiKey).slice(-4) : null,
      dbProvider: config?.provider ?? null,
      envApiKey: process.env.RESEND_API_KEY ? '••••' + process.env.RESEND_API_KEY.slice(-4) : null,
    };

    const result = await (async () => {
      const { sendTemplateEmail } = await import('@/features/email/email');
      const { usesBrevo } = await import('@/features/email/email-classification');
      /* The panel can also exercise a provider route: a template the Brevo
         routing would carry (digests, product mail, tips) goes out exactly
         as a broadcast would — through Brevo from the branded subdomain.
         Restricted to that set on purpose: an admin testing 'login_otp'
         would be sending a live OTP-shaped mail to an arbitrary address.
         Falls back to admin_test on Resend when the name is unknown. */
      const t = (parsed.data.templateName || '').trim();
      if (t && t !== 'admin_test' && usesBrevo(t)) {
        return sendTemplateEmail(parsed.data.to, t, { sentFor: 'the admin panel email settings' });
      }
      return sendTemplateEmail(parsed.data.to, 'admin_test', { sentFor: 'the admin panel email settings' });
    })();
    return NextResponse.json({ ...result, diagnostics });
  } catch (err: any) {
    console.error('[EMAIL TEST]', err?.message || err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// GET /api/admin/emails — list sent emails (email_jobs + delivery events)
export async function adminEmailsHandler(request: NextRequest) {
  try {
    const session = await requirePermission(request, 'email.read');
    if (session instanceof NextResponse) return session;

    if (request.method === 'GET') {
      const { searchParams } = new URL(request.url);
      const page = Math.max(1, parseInt(searchParams.get('page') || '1'));
      const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '50')));
      const skip = (page - 1) * limit;
      const status = searchParams.get('status');
      const template = searchParams.get('template');
      const to = searchParams.get('to');
      const eventKey = searchParams.get('eventKey');

      const where: Record<string, any> = {};
      if (status) where.status = status;
      if (template) where.templateSlug = { contains: template };
      if (to) where.toAddress = { contains: to };
      // Paste any event reference — the tirbeo event id stamped into the
      // payload ({ eventId } or { metadata: { eventId } } by producers), or
      // the job's own event key — and get exactly the mail that event caused.
      if (eventKey) {
        where.OR = [
          { eventKey },
          { payload: { path: ['eventId'], equals: eventKey } },
          { payload: { path: ['metadata', 'eventId'], equals: eventKey } },
        ];
      }

      const [jobs, total] = await Promise.all([
        prisma.email_jobs.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.email_jobs.count({ where }),
      ]);

      // Attach opened/delivery events for the visible page in one query.
      const deliveries = jobs.length
        ? await prisma.email_deliveries.findMany({
            where: { jobId: { in: jobs.map((j) => j.id) } },
            orderBy: { createdAt: 'asc' },
          }).catch(() => [])
        : [];
      const openedByJob = new Set(deliveries.filter((d) => d.event === 'opened').map((d) => d.jobId));

      const emails = jobs.map((j) => {
        const payload: any = (j.payload && typeof j.payload === 'object' ? j.payload : {}) as any;
        return {
          id: j.id,
          toEmail: j.toAddress,
          fromEmail: payload.fromEmail ?? null,
          subject: j.subject,
          eventKey: j.templateSlug,
          eventId: payload.eventId ?? payload.metadata?.eventId ?? null,
          status: j.status,
          category: j.kind,
          provider: payload.provider ?? null,
          messageId: payload.messageId ?? null,
          openedAt: openedByJob.has(j.id) ? j.sentAt : null,
          clickedAt: null,
          error: j.lastError,
          metadata: payload.metadata ?? null,
          createdAt: j.createdAt,
        };
      });

      return NextResponse.json({ emails, total, page, limit });
    }

    return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
  } catch (err: any) {
    console.error('[ADMIN EMAILS]', err?.message || err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// POST /api/admin/emails/reply — send a reply to an existing thread
export async function adminEmailReplyHandler(request: NextRequest) {
  try {
    const session = await requirePermission(request, 'tickets.answer');
    if (session instanceof NextResponse) return session;

    if (request.method === 'POST') {
      const body: any = await request.json();
      const schema = z.object({
        to: z.string().email(),
        subject: z.string().min(1),
        html: z.string().min(1),
        threadId: z.string().optional(),
        replyTo: z.string().email().optional(),
        /* The request this answers, quoted the way the person quoted it. With a
           reference the reply is the support mail — the same shape the
           confirmation was, so the thread reads as one thing; without one it is
           a plain mail from the same address. */
        refCode: z.string().max(40).optional(),
        receivedAt: z.string().max(60).optional(),
      });
      const parsed = schema.safeParse(body);
      if (!parsed.success) return NextResponse.json({ error: 'Invalid payload' }, { status: 400 });

      const { to, subject, html, threadId, replyTo, refCode, receivedAt } = parsed.data;
      const result = refCode
        ? await sendTemplateEmail(to, 'support_reply', {
            subject,
            refCode,
            threadUrl: getSupportThreadUrl(refCode),
            replyHtml: html,
            receivedAt: receivedAt
              ? new Date(receivedAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })
              : 'today',
          }, { replyTo, threadId, fromName: 'Tirbeo Support' })
        : await sendEmail(to, subject, html, {
            replyTo: replyTo || 'noreply@tirbeo.com',
            threadId,
            templateName: 'admin_reply',
            fromEmail: 'noreply@tirbeo.com',
            fromName: 'Tirbeo Support',
          });

      if (result.success) {
        /* The answer belongs in the ledger beside the question, under the same
           reference — that is what makes one code describe the whole thread for
           whoever reads it next. Best-effort: a failed write must not unsend a
           mail a person is waiting on. */
        if (refCode) {
          const recipient = await prisma.user
            .findFirst({
              where: { emails: { some: { address: to.toLowerCase() } } },
              select: { id: true },
            })
            .catch(() => null);
          /* What was said, as text. The mail's markup is not readable anywhere
             but a mail client, and both screens that show this thread — the
             panel's and the account's own request record — need the words. */
          const said = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          await prisma.activityEvent
            .create({
              data: {
                userId: recipient?.id ?? null,
                kind: 'support.reply',
                title: subject,
                detail: `Answered ${refCode} by mail.`,
                severity: 'info',
                metadata: { refCode, to, byAdmin: session.userId, message: said.slice(0, 2000) } as never,
              },
            })
            .catch(() => {});
          /* The account is told in its own app, not only by mail. A reply that
             only lands in an inbox is a reply the person may never see — and
             the request record on their status screen would stay "waiting on
             us" long after somebody answered it. */
          if (recipient?.id) {
            const { createNotification } = await import('@/features/notifications/notifications');
            createNotification({
              userId: recipient.id,
              type: 'support',
              title: 'The team replied to your request',
              body: said.slice(0, 180),
              link: `/support/thread/${encodeURIComponent(refCode)}`,
              /* The reply mail above is this answer. Letting the notification
                 send its own copy too is how one reply arrived twice, and the
                 second copy only quoted the notification, not the thread. */
              skipEmail: true,
              metadata: { refCode, subject },
            }).catch(() => {});
          }
        }
        return NextResponse.json({ ...result, message: 'Reply sent successfully' });
      }
      return NextResponse.json({ error: result.error || 'Failed to send reply' }, { status: 500 });
    }

    return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
  } catch (err: any) {
    console.error('[ADMIN EMAIL REPLY]', err?.message || err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// GET /api/admin/emails/[id] — get single email details
export async function adminEmailDetailHandler(request: NextRequest, id: string) {
  try {
    const session = await requirePermission(request, 'email.read');
    if (session instanceof NextResponse) return session;

    const job = await prisma.email_jobs.findUnique({ where: { id } }).catch(() => null);
    if (!job) return NextResponse.json({ error: 'Email not found' }, { status: 404 });
    const deliveries = await prisma.email_deliveries.findMany({
      where: { jobId: id },
      orderBy: { createdAt: 'asc' },
    }).catch(() => []);
    return NextResponse.json({ ...job, deliveries });
  } catch (err: any) {
    console.error('[ADMIN EMAIL DETAIL]', err?.message || err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
