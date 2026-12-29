import type { InputRichBlock, RichBlock, RichText } from 'grammy/types';
import type { FormattingSpan } from '../types/domain.js';

type Block = InputRichBlock | RichBlock;

// Use the same plain text for history and Reply. Capture formatting only when inspecting a Reply.
// Never serialize Telegram users, media, button actions or link targets into the model context.
export function describeRichMessage(blocks: Block[], spans?: FormattingSpan[]) {
  let text = '';
  let blockCount = 0;

  function mark(type: string, start: number) {
    if (text.length > start) spans?.push([type, start, text.length - start]);
  }

  function inline(value: RichText) {
    if (typeof value === 'string') {
      text += value;
    } else if (Array.isArray(value)) {
      value.forEach(inline);
    } else {
      const start = text.length;
      if ('text' in value) inline(value.text);
      else if (value.type === 'custom_emoji') text += value.alternative_text;
      else if (value.type === 'mathematical_expression') text += value.expression;
      else if (value.type === 'button') inline(value.button.text);
      mark(value.type === 'date_time' ? 'date_time_' + value.date_time_format : value.type, start);
    }
  }

  function describe(items: Block[], indent = '') {
    blockCount += items.length;
    items.forEach((block, index) => {
      if (index) text += '\n';
      const start = text.length;
      let style: string = block.type;
      switch (block.type) {
        case 'paragraph':
          inline(block.text);
          return;
        case 'heading':
          inline(block.text);
          style = 'heading_' + block.size;
          break;
        case 'divider':
          text += '───';
          break;
        case 'details':
          inline(block.summary);
          mark('summary', start);
          text += '\n';
          describe(block.blocks, indent);
          break;
        case 'blockquote':
          describe(block.blocks, indent);
          break;
        case 'list':
          blockCount += block.items.length;
          if (block.items[0]?.type) style = 'ordered_list';
          block.items.forEach((item, i) => {
            if (i) text += '\n';
            const label = item.type ? String(item.value ?? i + 1) + '.' : '•';
            text += indent + (item.has_checkbox ? (item.is_checked ? '☑' : '☐') : label) + ' ';
            describe(item.blocks, indent + '  ');
          });
          break;
        case 'table':
          blockCount += block.cells.length;
          if (block.caption) {
            inline(block.caption);
            text += '\n';
          }
          block.cells.forEach((row, i) => {
            if (i) text += '\n';
            row.forEach((cell, j) => {
              if (j) text += ' | ';
              const cellStart = text.length;
              inline(cell.text ?? '');
              if (cell.is_header) mark('table_header', cellStart);
            });
          });
          break;
        case 'mathematical_expression':
          text += block.expression;
          break;
        case 'buttons':
          block.buttons.forEach((button, i) => {
            if (i) text += ' | ';
            inline(button.text);
          });
          break;
        default:
          if ('text' in block) inline(block.text);
          else if ('caption' in block && block.caption) inline(block.caption.text);
      }
      mark(style, start);
    });
  }

  describe(blocks);
  return { text, blockCount };
}
