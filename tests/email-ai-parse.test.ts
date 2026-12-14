import { describe, expect, it } from 'vitest';
import { EmailCopySchema, parseAiJson } from '../features/email/email-ai';

/* Small free models drift from the schema in predictable ways. These are the
   exact shapes seen in the logs, so a regression here is caught before it
   costs a letter. */

describe('parseAiJson', () => {
  it('reads a fenced JSON reply', () => {
    const text = '```json\n{"subject":"Hello","blocks":[{"type":"paragraph","text":"Hi"}]}\n```';
    expect(parseAiJson(text)).toMatchObject({ subject: 'Hello' });
  });

  it('repairs a trailing comma', () => {
    const text = '{"subject":"Hello","blocks":[{"type":"paragraph","text":"Hi"},]}';
    expect(() => parseAiJson(text)).not.toThrow();
    expect(parseAiJson(text)).toMatchObject({ subject: 'Hello' });
  });

  it('repairs smart quotes and a newline inside a string', () => {
    const text = '{“subject”:“Hello”,“blocks”:[{“type”:“paragraph”,“text”:“line one\nline two”}]}';
    const parsed = parseAiJson(text) as any;
    expect(parsed.subject).toBe('Hello');
    expect(parsed.blocks[0].text).toContain('line one');
  });

  it('pulls the object out of surrounding prose', () => {
    const text = 'Sure! Here is the JSON:\n{"subject":"Hello","blocks":[{"type":"paragraph","text":"Hi"}]}\nEnjoy.';
    expect(parseAiJson(text)).toMatchObject({ subject: 'Hello' });
  });
});

describe('EmailCopySchema tolerance', () => {
  it('turns a bare string block into a paragraph', () => {
    const parsed = EmailCopySchema.parse({
      subject: 'Hello',
      blocks: ['A plain sentence.'],
    });
    expect(parsed.blocks[0]).toEqual({ type: 'paragraph', text: 'A plain sentence.' });
  });

  it('accepts content instead of text, and a missing type', () => {
    const parsed = EmailCopySchema.parse({
      subject: 'Hello',
      blocks: [{ content: 'Body copy from a smaller model.' }],
    });
    expect(parsed.blocks[0]).toEqual({ type: 'paragraph', text: 'Body copy from a smaller model.' });
  });

  it('falls back to title when subject is missing and keeps it one line', () => {
    const parsed = EmailCopySchema.parse({
      title: 'A  two-line\nsubject',
      blocks: [{ type: 'paragraph', text: 'Hi' }],
    });
    expect(parsed.subject).toBe('A two-line subject');
  });
});
