import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { renderMarkdown, userMessage } from '../app/chat/_render';

const html = (text: string) => renderToStaticMarkup(createElement('div', null, renderMarkdown(text)));

describe('chat rendering', () => {
  test('renders bold without ** and without crashing', () => {
    expect(html('**Total:** ₹374')).toBe('<div><strong>Total:</strong> ₹374</div>');
  });
  test('never renders raw HTML', () => {
    expect(html('<img src=x onerror=alert(1)>Hi')).toBe('<div>Hi</div>');
  });
  test('hides the tool hint but keeps the budget warning', () => {
    expect(userMessage('Cart total is above ₹500. Confirm with place_order.')).toBe('Cart total is above ₹500.');
    expect(userMessage('Preview ready. Confirm with place_order.')).toBe('Preview ready.');
  });
});
