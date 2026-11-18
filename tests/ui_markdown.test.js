'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

async function loadMarkdown() {
  return import('../public/markdown.mjs');
}

test('Markdown: raw HTML and script tags are escaped, never rendered', async () => {
  const { renderMarkdown } = await loadMarkdown();
  const html = renderMarkdown('<script>alert(1)</script>\n<img src=x onerror=alert(2)>');
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&lt;img'));
  assert.ok(html.includes('onerror=alert(2)'));
});

test('Markdown: javascript: links degrade to plain text', async () => {
  const { renderMarkdown } = await loadMarkdown();
  const html = renderMarkdown('[click](javascript:alert(1))');
  assert.ok(!html.includes('<a'));
  assert.ok(html.includes('click'));
});

test('Markdown: safe http(s) links get noopener and nofollow', async () => {
  const { renderMarkdown } = await loadMarkdown();
  const html = renderMarkdown('[NERO](https://example.com/docs)');
  assert.ok(html.includes('href="https://example.com/docs"'));
  assert.ok(html.includes('rel="noopener noreferrer nofollow"'));
  assert.ok(html.includes('target="_blank"'));
});

test('Markdown: bold, italic, inline code and fenced code render safely', async () => {
  const { renderMarkdown } = await loadMarkdown();
  const html = renderMarkdown('**bold** and *italic* and `a<b>`\n\n```js\nif (a < b) { x(); }\n```');
  assert.ok(html.includes('<strong>bold</strong>'));
  assert.ok(html.includes('<em>italic</em>'));
  assert.ok(html.includes('<code>a&lt;b&gt;</code>'));
  assert.ok(html.includes('<pre><code class="language-js">'));
  assert.ok(html.includes('if (a &lt; b)'));
});

test('Markdown: headings, lists and blockquotes render', async () => {
  const { renderMarkdown } = await loadMarkdown();
  const html = renderMarkdown('# Title\n\n- one\n- two\n\n1. first\n\n> quoted');
  assert.ok(html.includes('<h1>Title</h1>'));
  assert.ok(html.includes('<ul><li>one</li><li>two</li></ul>'));
  assert.ok(html.includes('<ol><li>first</li></ol>'));
  assert.ok(html.includes('<blockquote>quoted</blockquote>'));
});

test('Markdown: unterminated code fences still render as escaped text', async () => {
  const { renderMarkdown } = await loadMarkdown();
  const html = renderMarkdown('```\n<script>alert(1)</script>');
  assert.ok(html.includes('<pre><code>'));
  assert.ok(!html.includes('<script>'));
});
