import type { ReactNode } from 'react';

// Minimal in-repo markdown -> React, safe by default: only inline emphasis,
// inline code, strikethrough and links are rendered. Everything else is plain text.
// Raw HTML is stripped so content from untrusted sources cannot inject markup.

/**
 * Render assistant text as inline markdown or as safe plain text.
 *
 * - If the text contains raw HTML, the visible output is the stripped plain
 *   text with ** bold markers removed (no markup is rendered at all).
 * - Otherwise, inline markdown is rendered: _em_, __strong__, `code`,
 *   ~~del~~, and safe http/https links only.
 */
export function renderMarkdown(text: string): ReactNode {
  if (!text) return null;
  const hadHtml = /<[^>]*>/.test(text);
  const noHtml = stripHtml(text);
  if (hadHtml) {
    return <>{renderTextNode(noHtml)}</>;
  }
  return <>{parseInline(noHtml)}</>;
}

export function stripHtml(text: string): string {
  // Strip any raw HTML from text that may come from an untrusted source.
  // We keep newlines so the markdown parser can still insert <br/>.
  return text.replace(/<[^>]*>/g, '');
}

export function renderText(text: string): string {
  // Plain-text fallback: strip raw HTML, then remove ** bold markers so the
  // visible text keeps its words but loses the markdown and any HTML surface.
  const noHtml = stripHtml(text);
  const noBold = noHtml.replace(/\*\*([^*]+)\*\*/g, '$1');
  return noBold;
}

type InlineNode =
  | { kind: 'text'; text: string }
  | { kind: 'em'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'del'; text: string }
  | { kind: 'link'; href: string; text: string }
  | { kind: 'br' };

function renderTextNode(text: string): InlineNode[] {
  return [{ kind: 'text', text }];
}

function parseInline(input: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let i = 0;

  while (i < input.length) {
    if (input[i] === '\n') {
      nodes.push({ kind: 'br' });
      i++;
      continue;
    }

    // code span
    if (input[i] === '`') {
      const end = input.indexOf('`', i + 1);
      if (end !== -1) {
        nodes.push({ kind: 'code', text: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // link
    if (input[i] === '[' && linkStart(input, i)) {
      const titleEnd = linkTitleEnd(input, i);
      const hrefStart = titleEnd + 1;
      if (hrefStart < input.length && input[hrefStart] === '(') {
        const hrefEnd = input.indexOf(')', hrefStart + 1);
        if (hrefEnd !== -1) {
          const title = input.slice(i + 1, titleEnd);
          const href = input.slice(hrefStart + 1, hrefEnd);
          if (isSafeHref(href)) {
            nodes.push({ kind: 'link', href, text: title });
            i = hrefEnd + 1;
            continue;
          }
        }
      }
    }

    // emphasis / strong (only runs of underscores for safety)
    if (input[i] === '_') {
      if (strongStart(input, i)) {
        const end = strongEnd(input, i);
        nodes.push({ kind: 'strong', text: input.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
      if (emStart(input, i)) {
        const end = emEnd(input, i);
        nodes.push({ kind: 'em', text: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // strikethrough
    if (input[i] === '~' && input[i + 1] === '~') {
      const end = input.indexOf('~~', i + 2);
      if (end !== -1) {
        nodes.push({ kind: 'del', text: input.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
    }

    // a normal character
    let start = i;
    while (i < input.length && input[i] !== '\n' && input[i] !== '`' && input[i] !== '[' && input[i] !== '_' && input[i] !== '~') {
      i++;
    }
    if (i > start) {
      nodes.push({ kind: 'text', text: input.slice(start, i) });
    }
  }

  return nodes;
}

function linkStart(input: string, i: number): boolean {
  if (input[i] !== '[') return false;
  let j = i + 1;
  let saw = false;
  while (j < input.length && input[j] !== ']') {
    if (input[j] === '[') return false;
    saw = true;
    j++;
  }
  return saw && j < input.length;
}

function linkTitleEnd(input: string, i: number): number {
  let j = i + 1;
  while (j < input.length && input[j] !== ']') {
    if (input[j] === '[') return j - 1;
    j++;
  }
  return j - 1;
}

function isSafeHref(href: string): boolean {
  try {
    const u = new URL(href);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

// strong: __text__
function strongStart(input: string, i: number): boolean {
  return input[i] === '_' && input[i + 1] === '_' && !(i > 0 && /[\s`*_[\]]/.test(input[i - 1]));
}

function strongEnd(input: string, i: number): number {
  const start = i;
  let j = i + 2;
  while (j < input.length) {
    if (input[j] === '_' && input[j + 1] === '_' && !(j + 2 < input.length && /[\s`*_[\]]/.test(input[j + 2]))) {
      return j;
    }
    j++;
  }
  return start;
}

// em: _text_
function emStart(input: string, i: number): boolean {
  return input[i] === '_' && i > 0 && /\S/.test(input[i - 1]) && !(i + 1 < input.length && /[\s`*_[\]]/.test(input[i + 1]));
}

function emEnd(input: string, i: number): number {
  const start = i;
  let j = i + 1;
  while (j < input.length) {
    if (input[j] === '_' && !(j + 1 < input.length && /[\s`*_[\]]/.test(input[j + 1]))) {
      return j;
    }
    j++;
  }
  return start;
}
