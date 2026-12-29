import type { MessageEntity } from 'grammy/types';
import { z } from 'zod';

const MAX_LENGTH = 4096;
const plain = z.string().min(1).max(MAX_LENGTH);
const part = z.union([plain, z.strictObject({
  style: z.enum(['bold', 'italic', 'underline', 'strikethrough', 'spoiler', 'code', 'pre', 'blockquote', 'expandable_blockquote']),
  text: plain,
})]);

function content(value: z.infer<typeof part>): string {
  return typeof value === 'string' ? value : value.text;
}

export const messageTextSchema = z.union([plain, z.array(part).min(1)]).superRefine((input, ctx) => {
  if (typeof input === 'string') return;
  const pieces = input.map(content);
  if (pieces.reduce((length, piece) => length + piece.length, 0) > MAX_LENGTH) {
    ctx.addIssue({ code: 'custom', message: `Сократи весь текст сообщения до ${MAX_LENGTH} символов.` });
  }
  input.forEach((value, i) => {
    if (typeof value === 'string' || (value.style !== 'blockquote' && value.style !== 'expandable_blockquote')) return;
    const startsLine = i === 0 || pieces[i - 1]?.endsWith('\n') || value.text.startsWith('\n');
    const endsLine = i === input.length - 1 || pieces[i + 1]?.startsWith('\n') || value.text.endsWith('\n');
    if (!startsLine || !endsLine) {
      ctx.addIssue({ code: 'custom', path: [i], message: 'Выдели под цитату одну или несколько полных строк.' });
    }
  });
});

export function renderMessageText(input: z.infer<typeof messageTextSchema>) {
  const entities: MessageEntity[] = [];
  if (typeof input === 'string') return { text: input, entities };

  let text = '';
  for (const piece of input) {
    const value = content(piece);
    if (typeof piece !== 'string') {
      // Telegram offsets and JS string lengths both use UTF-16 code units.
      const start = value.search(/[^\n]/);
      const length = value.trimEnd().length - start;
      if (start >= 0 && length > 0) entities.push({ type: piece.style, offset: text.length + start, length });
    }
    text += value;
  }
  return { text, entities };
}
