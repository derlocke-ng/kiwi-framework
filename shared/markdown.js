// Markdown → safe HTML. Notes come from other people, and this origin holds
// your private keys, so every bit of rendered HTML goes through DOMPurify.

import { Marked } from './marked.esm.js';
import DOMPurify from './purify.es.mjs';

const marked = new Marked({ gfm: true, breaks: true });

const BLOCK = {
  FORBID_TAGS: ['style', 'form', 'button', 'select', 'textarea', 'option', 'dialog', 'template', 'svg', 'math'],
  FORBID_ATTR: ['style', 'class', 'id', 'name', 'srcset'],
  ALLOW_DATA_ATTR: false,
};
const INLINE = {
  ALLOWED_TAGS: ['a', 'strong', 'b', 'em', 'i', 'code', 'del', 's', 'mark', 'kbd', 'sub', 'sup', 'br'],
  ALLOWED_ATTR: ['href', 'title'],
};

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.nodeName === 'A' && node.getAttribute('href')) {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer nofollow ugc');
  }
  if (node.nodeName === 'IMG') {
    node.setAttribute('loading', 'lazy');
    node.setAttribute('referrerpolicy', 'no-referrer');
  }
  if (node.nodeName === 'INPUT') {
    // The only inputs markdown produces are task-list checkboxes; force anything else into one.
    node.setAttribute('type', 'checkbox');
    node.setAttribute('disabled', '');
  }
});

/** Text nested so deep that the parser gives up (thousands of `>` in a row) is shown as it was typed. */
function render(md, parse, rules) {
  const text = String(md ?? '');
  let html;
  try {
    html = parse(text);
  } catch {
    html = `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>`;
  }
  return DOMPurify.sanitize(html, rules);
}

export function renderMarkdown(md) {
  return render(md, (text) => marked.parse(text), BLOCK);
}

export function renderInline(md) {
  return render(md, (text) => marked.parseInline(text), INLINE);
}
