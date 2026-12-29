import type { Message, MessageEntity, RichText, TextQuote } from 'grammy/types';
import type { FormattingSpan } from '../types/domain.js';
import { describeRichMessage } from './richMessageText.js';

const MAX_SPANS = 96;

// grammY's TextQuote declaration predates the rich_texts field of the Bot API.
type Quote = TextQuote & { rich_texts?: RichText[] };
type ReplyContent = Pick<Message, 'text' | 'entities' | 'caption' | 'caption_entities' | 'rich_message'>;

function entitySpans(text: string | null, entities: MessageEntity[] = []): FormattingSpan[] {
  const spans: FormattingSpan[] = [];
  if (!text) return spans;
  for (const entity of entities) {
    const { type, offset, length } = entity;
    if (offset < 0 || length < 1 || offset + length > text.length) continue;
    switch (type) {
      case 'bold': case 'italic': case 'underline': case 'strikethrough': case 'spoiler':
      case 'code': case 'pre': case 'blockquote': case 'expandable_blockquote':
      case 'text_link': case 'text_mention': case 'custom_emoji':
        spans.push([type, offset, length]);
        break;
      case 'date_time':
        spans.push(['date_time_' + entity.date_time_format, offset, length]);
        break;
    }
  }
  return spans;
}

function firstSpans(spans: FormattingSpan[]) {
  return spans.sort((a, b) => a[1] - b[1] || b[2] - a[2]).slice(0, MAX_SPANS);
}

export function describeReply(reply: ReplyContent, quote?: Quote) {
  const { rich_message: rich } = reply;
  const plain = reply.text ?? reply.caption ?? null;
  const formatting = rich ? [] : entitySpans(plain, reply.text !== undefined ? reply.entities : reply.caption_entities);
  const text = rich ? describeRichMessage(rich.blocks, formatting).text : plain;

  const richQuote = quote?.rich_texts;
  const quoteFormatting = richQuote?.length ? [] : entitySpans(quote?.text ?? null, quote?.entities);
  const selected = richQuote?.length
    ? describeRichMessage(richQuote.map((part) => ({ type: 'paragraph', text: part })), quoteFormatting).text
    : quote?.text ?? null;

  return {
    text, quote: selected,
    ...(formatting.length && { formatting: firstSpans(formatting) }),
    ...(quoteFormatting.length && { quoteFormatting: firstSpans(quoteFormatting) }),
    ...((formatting.length > MAX_SPANS || quoteFormatting.length > MAX_SPANS) && { formattingTruncated: true as const }),
  };
}
