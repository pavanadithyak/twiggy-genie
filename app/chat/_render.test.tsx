import { describe, expect, test } from 'vitest';
import {
  renderMarkdown,
  renderText,
  stripHtml,
} from './_render';

// A small text extractor used only in tests. It works on the exact shapes
// renderMarkdown returns here (Fragment with inline node objects).
function textOf(node: unknown): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    const p = (node as { props: { children?: string | unknown } }).props;
    if (typeof p.children === 'string') return p.children;
    if (Array.isArray(p.children)) return p.children.map(textOf).join('');
    if (p.children) return textOf(p.children);
    return '';
  }
  return '';
}

describe('chat markdown / plain text rendering', () => {
  test('strips raw HTML tags', () => {
    expect(stripHtml('<b>Hi</b>')).toBe('Hi');
    expect(stripHtml('<script>alert(1)</script>Hello')).toBe('Hello');
    expect(stripHtml('<a href="x">link</a>')).toBe('link');
    expect(stripHtml('no tags here')).toBe('no tags here');
  });

  test('strips HTML and keeps newlines', () => {
    expect(stripHtml('<b>line one</b>\n<b>line two</b>')).toBe('line one\nline two');
  });

  test('plain text removes ** bold markers', () => {
    expect(renderText('Pick **chicken biryani** for two')).toBe('Pick chicken biryani for two');
    expect(renderText('No **bold** here')).toBe('No bold here');
    expect(renderText('Mix **bold** and plain')).toBe('Mix bold and plain');
  });

  test('plain text strips HTML first, then bold', () => {
    expect(renderText('<b>**bold**</b> still **bold**')).toBe('bold still bold');
  });

  test('inline markdown renders emphasis and code', () => {
    const node = renderMarkdown('_veg_ **nonveg** `dish_id`');
    expect(textOf(node)).toBe('veg nonveg dish_id');
  });

  test('inline markdown renders strikethrough', () => {
    const node = renderMarkdown('~~old~~ new');
    expect(textOf(node)).toBe('old new');
  });

  test('inline markdown renders safe links', () => {
    const node = renderMarkdown('[Vue](https://vuejs.org)');
    expect(textOf(node)).toBe('Vue');
  });

  test('unsafe link schemes are rendered as plain text', () => {
    const node = renderMarkdown('[bad](javascript:alert(1))');
    expect(textOf(node)).toBe('[bad](javascript:alert(1))');
  });

  test('raw HTML content falls back to plain text, not rendered markdown', () => {
    const withHtml = '<b>Pick **chicken biryani**</b>';
    const node = renderMarkdown(withHtml);
    // When the input contained HTML, the parser must not render markdown
    // over the leftovers. The visible text should be the stripped plain text
    // with the ** markers removed.
    expect(textOf(node)).toBe('Pick chicken biryani');
  });

  test('mixed content keeps words but loses unsafe markup', () => {
    const input = 'Order **Ghee Dosa** <script>steal(cart)</script> now';
    const node = renderMarkdown(input);
    expect(textOf(node)).toBe('Order Ghee Dosa steal(cart) now');
  });

  test('empty input returns an empty node that renders to empty string', () => {
    expect(textOf(renderMarkdown(''))).toBe('');
    expect(textOf(renderMarkdown('   '))).toBe('   ');
  });
});
