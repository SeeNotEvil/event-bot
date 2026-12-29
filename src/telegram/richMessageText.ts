import type { InputRichBlock, RichBlock, RichText } from 'grammy/types';

// Keep the visible content in history, including details, without serializing Telegram users or link targets.
export function describeRichMessage(blocks: (InputRichBlock | RichBlock)[]) {
  let blockCount = 0;
  function inline(value: RichText): string {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(inline).join('');
    if ('text' in value) return inline(value.text);
    if (value.type === 'custom_emoji') return value.alternative_text;
    if (value.type === 'mathematical_expression') return value.expression;
    if (value.type === 'button') return inline(value.button.text);
    return '';
  }

  function describe(items: (InputRichBlock | RichBlock)[], indent = ''): string {
    blockCount += items.length;
    return items.map((block): string => {
      switch (block.type) {
        case 'divider': return '───';
        case 'details': return inline(block.summary) + '\n' + describe(block.blocks, indent);
        case 'blockquote': return describe(block.blocks, indent);
        case 'list':
          blockCount += block.items.length;
          return block.items.map((item, i) => {
            const label = item.type ? String(item.value ?? i + 1) + '.' : '•';
            return indent + label + ' ' + describe(item.blocks, indent + '  ');
          }).join('\n');
        case 'table':
          blockCount += block.cells.length;
          return block.cells.map((row) => row.map((cell) => inline(cell.text ?? '')).join(' | ')).join('\n');
        default: return 'text' in block ? inline(block.text) : '';
      }
    }).join('\n');
  }
  const text = describe(blocks);
  return { text, blockCount };
}
