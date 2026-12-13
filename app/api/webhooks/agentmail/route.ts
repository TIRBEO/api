import { NextRequest, NextResponse } from 'next/server';
import {
  agentInboxId,
  replyToAgentMessage,
  verifyAgentMailWebhook,
} from '@/features/email/agentmail';

export const runtime = 'nodejs';

/**
 * AgentMail inbound webhook.
 *
 * Register `https://<api host>/api/webhooks/agentmail` in AgentMail with the
 * `message.received` event and put the returned `whsec_…` secret in
 * `AGENTMAIL_WEBHOOK_SECRET`. Every call is signature-checked before it is
 * allowed to make the agent reply; an unsigned or stale call gets 401.
 */
export async function POST(request: NextRequest) {
  // The signature covers the exact bytes, so read the raw text first.
  const raw = await request.text();

  if (!verifyAgentMailWebhook(raw, request.headers)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }

  let event: {
    event_type?: string;
    message?: {
      message_id?: string;
      inbox_id?: string;
      from?: string;
      subject?: string;
      text?: string;
      extracted_text?: string;
    };
  };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  if (event.event_type !== 'message.received') {
    return NextResponse.json({ ok: true, ignored: event.event_type ?? 'unknown' });
  }

  const message = event.message;
  const messageId = message?.message_id;
  if (!messageId) {
    return NextResponse.json({ ok: true, ignored: 'no message id' });
  }

  // Do not answer the agent's own mail (a reply loops straight back).
  const inboxId = await agentInboxId();
  if (inboxId && message?.inbox_id === inboxId) {
    return NextResponse.json({ ok: true, ignored: 'own message' });
  }

  const inbound = (message?.extracted_text || message?.text || '').trim();
  const preview = inbound ? `\n\nYour message:\n"${inbound.slice(0, 500)}"` : '';

  try {
    const sent = await replyToAgentMessage(messageId, {
      text: `Thanks — your message reached the agent${message?.subject ? ` about "${message.subject}"` : ''}. It will follow up here.${preview}`,
    });
    return NextResponse.json({ ok: true, replyMessageId: sent?.messageId ?? null });
  } catch (err: any) {
    console.error('[AGENTMAIL] reply failed:', err?.message || err);
    // 200 keeps AgentMail from retrying a reply that will fail again.
    return NextResponse.json({ ok: false, error: 'reply failed' });
  }
}
