import { createElement, type ReactNode } from 'react';

// Tiny safe markdown: **bold**, `code` and newlines. React escapes all text,
// and HTML tags are removed, so model or restaurant text cannot inject markup.

export function stripHtml(text: string): string {
  return text.replace(/<[^>]*>/g, '');
}

export function renderText(text: string): string {
  return stripHtml(text).replace(/\*\*([^*]+)\*\*/g, '$1');
}

export function renderMarkdown(text: string): ReactNode[] {
  return stripHtml(text)
    .split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g)
    .map((part, i) => {
      if (/^\*\*[^*\n]+\*\*$/.test(part)) return createElement('strong', { key: i }, part.slice(2, -2));
      if (/^`[^`\n]+`$/.test(part)) return createElement('code', { key: i }, part.slice(1, -1));
      return part;
    });
}

// The preview message is written for MCP clients; hide the tool hint from people.
export function userMessage(message: string): string {
  return renderText(message).replace(/\s*Confirm with place_order\./g, '').trim();
}
