import type { InputRichBlock, InputRichMessage, RichText, User } from 'grammy/types';
import { z } from 'zod';
import { localDateTimeSchema } from '../application/notifications/schemas.js';
import { parseLocalDateTime } from '../application/notifications/time.js';
import { describeRichMessage } from './richMessageText.js';

export class RichMessageFormatError extends Error {}

const plain = z.string().min(1).max(32_768);
const link = z.string().max(2048).regex(/^https?:\/\/[^\s]+$/i).refine((value) => {
  const url = URL.parse(value);
  return url !== null && !url.username && !url.password;
}, 'Нужна ссылка HTTP(S) без логина и пароля.');

// Named subschemas keep the same inline formatting rules out of every table cell and list item in the tool spec.
const line = z.union([plain, z.array(z.union([
  plain,
  z.strictObject({ style: z.enum(['bold', 'italic', 'underline', 'strikethrough', 'marked', 'spoiler', 'code']), text: plain }),
  z.strictObject({ style: z.literal('link'), text: plain, url: link }),
  z.strictObject({ style: z.literal('date_time'), at: localDateTimeSchema, format: z.enum(['t', 'd', 'dt', 'wdt', 'r']) }),
])).min(1)]).meta({ id: 'RichLine' });

const row = z.array(line).min(1).max(20);
const block = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('heading'), size: z.literal([1, 2, 3, 4, 5, 6]), text: line }),
  z.strictObject({ type: z.enum(['paragraph', 'footer', 'blockquote', 'expandable_blockquote']), text: line }),
  z.strictObject({ type: z.literal('divider') }),
  z.strictObject({ type: z.enum(['list', 'ordered_list']), items: z.array(z.union([
    line, z.strictObject({ text: line, children: z.array(line).min(1) }),
  ])).min(1) }),
  z.strictObject({ type: z.literal('table'), headers: row, rows: z.array(row).min(1) }),
]).meta({ id: 'RichBlock' });

export const richBlocksSchema = z.array(z.union([
  block,
  z.strictObject({ type: z.literal('details'), summary: line, blocks: z.array(block).min(1) }),
])).min(1).max(500);

type Line = z.infer<typeof line>;
type Block = z.infer<typeof richBlocksSchema>[number];
export type VerifiedMention = { text: string; user: User };

export function renderRichMessage(source: Block[], timezone: string, mention?: VerifiedMention) {
  let mentioned = false;
  function plainText(value: string, visible: boolean): RichText {
    if (!mention || !visible || !value.includes(mention.text)) return value;
    const start = value.indexOf(mention.text);
    const before = value.slice(0, start);
    const after = value.slice(start + mention.text.length);
    mentioned = true;
    const name: RichText = { type: 'text_mention', text: mention.text, user: mention.user };
    return [...(before ? [before] : []), name, ...(after ? [after] : [])];
  }

  function inline(value: Line, visible = false): RichText {
    if (typeof value === 'string') return plainText(value, visible);
    return value.map((part): RichText => {
      if (typeof part === 'string') return plainText(part, visible);
      if (part.style === 'link') return { type: 'url', text: part.text, url: part.url };
      if (part.style === 'date_time') {
        const at = parseLocalDateTime(part.at, timezone);
        if (!at) throw new RichMessageFormatError('Проверь местное время date_time в часовом поясе чата.');
        const display = part.format === 't' ? 'HH:mm' : part.format === 'd' ? 'dd.MM.yyyy' : 'dd.MM.yyyy HH:mm';
        return { type: 'date_time', unix_time: at.toUnixInteger(), date_time_format: part.format, text: at.toFormat(display) };
      }
      return { type: part.style, text: part.text };
    });
  }

  function render(block: Block, visible: boolean): InputRichBlock {
    switch (block.type) {
      case 'heading': return { type: 'heading', size: block.size, text: inline(block.text, visible) };
      case 'paragraph': return { type: 'paragraph', text: inline(block.text, visible) };
      case 'footer':
      case 'expandable_blockquote': return { type: block.type, text: inline(block.text) };
      case 'blockquote': return { type: 'blockquote', blocks: [{ type: 'paragraph', text: inline(block.text) }] };
      case 'divider': return { type: 'divider' };
      case 'details': return { type: 'details', summary: inline(block.summary), blocks: block.blocks.map((child) => render(child, false)) };
      case 'list':
      case 'ordered_list': return {
        type: 'list',
        items: block.items.map((item, index) => {
          const nested = typeof item === 'object' && 'children' in item;
          const blocks: InputRichBlock[] = [{ type: 'paragraph', text: inline(nested ? item.text : item, visible) }];
          if (nested) blocks.push({ type: 'list', items: item.children.map((child) => ({
            blocks: [{ type: 'paragraph', text: inline(child, visible) }],
          })) });
          return block.type === 'list' ? { blocks } : { blocks, value: index + 1, type: '1' as const };
        }),
      };
      case 'table':
        if (block.rows.some((cells) => cells.length !== block.headers.length)) {
          throw new RichMessageFormatError('Число ячеек в каждой строке должно совпадать с числом заголовков.');
        }
        return { type: 'table', is_compact: true, cells: [block.headers, ...block.rows].map((cells, i) =>
          cells.map((cell) => ({ text: inline(cell), align: 'left', valign: 'top', ...(i === 0 && { is_header: true }) }))) };
    }
  }

  const blocks = source.map((item) => render(item, true));
  const { text, blockCount } = describeRichMessage(blocks);
  if (!text.trim() || source.every((item) => item.type === 'divider')) {
    throw new RichMessageFormatError('Добавь содержательный текст.');
  }
  // The plain transcript must also fit conversation_messages.content (MySQL TEXT).
  if (blockCount > 500 || [...text].length > 32_768 || Buffer.byteLength(text) > 65_535) {
    throw new RichMessageFormatError('Сократи сообщение. Учитываются также вложенные блоки, пункты списка и строки таблицы.');
  }
  if (mention && !mentioned) throw new RichMessageFormatError('Размести mentionText в одном обычном фрагменте вне цитат, таблиц и details.');
  const message: InputRichMessage = { blocks, skip_entity_detection: true };
  return { message, text };
}
