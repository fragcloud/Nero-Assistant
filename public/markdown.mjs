/**
 * Small, dependency-free Markdown renderer for model output.
 *
 * Security: every character is HTML-escaped before any formatting runs. Raw
 * HTML, script tags, event-handler attributes and non-http(s) links can never
 * reach the DOM as markup. This is deliberately a subset of Markdown.
 */

const ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPE_MAP[char]);
}

function safeHref(raw) {
  const href = String(raw || '').trim();
  if (!/^https?:\/\//i.test(href)) return null;
  if (/[\s"'<>]/.test(href)) return null;
  return href;
}

export function renderInline(raw) {
  let text = escapeHtml(raw);
  const slots = [];

  // Protect inline code first so ** and [] inside it stay literal.
  text = text.replace(/`([^`\n]+)`/g, (_match, code) => {
    slots.push(`<code>${code}</code>`);
    return `\u0000${slots.length - 1}\u0000`;
  });

  text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label, hrefRaw) => {
    const href = safeHref(hrefRaw);
    if (!href) return label;
    return `<a href="${href}" target="_blank" rel="noopener noreferrer nofollow">${label}</a>`;
  });

  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, '$1<em>$2</em>');
  text = text.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?:;])/g, '$1<em>$2</em>');

  text = text.replace(/\u0000(\d+)\u0000/g, (_match, index) => slots[Number(index)] || '');
  return text;
}

function isFence(line) {
  return /^\s*```/.test(line);
}

function fenceLanguage(line) {
  const match = /^\s*```([A-Za-z0-9_+-]*)/.exec(line);
  return match && match[1] ? match[1].toLowerCase() : '';
}

function isListItem(line) {
  return /^\s*(?:[-*+]|\d+\.)\s+/.test(line);
}

function listKind(line) {
  return /^\s*\d+\.\s+/.test(line) ? 'ol' : 'ul';
}

function listBody(line) {
  return line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '');
}

function isHr(line) {
  return /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
}

function isHeading(line) {
  return /^\s*#{1,6}\s+/.test(line);
}

function isQuote(line) {
  return /^\s*>\s?/.test(line);
}

/**
 * Render a Markdown subset to safe HTML.
 * @param {string} source
 * @returns {string}
 */
export function renderMarkdown(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let list = null;
  let inCode = false;
  let codeLanguage = '';
  let codeLines = [];

  const closeList = () => {
    if (list) {
      out.push(`</${list}>`);
      list = null;
    }
  };

  for (const line of lines) {
    if (inCode) {
      if (isFence(line)) {
        const langClass = codeLanguage ? ` class="language-${codeLanguage}"` : '';
        out.push(`<pre><code${langClass}>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        inCode = false;
        codeLines = [];
        codeLanguage = '';
      } else {
        codeLines.push(line);
      }
      continue;
    }

    if (isFence(line)) {
      closeList();
      inCode = true;
      codeLanguage = fenceLanguage(line);
      codeLines = [];
      continue;
    }

    if (!line.trim()) {
      closeList();
      continue;
    }

    if (isHr(line)) {
      closeList();
      out.push('<hr />');
      continue;
    }

    if (isHeading(line)) {
      closeList();
      const match = /^\s*(#{1,6})\s+(.*)$/.exec(line);
      const level = Math.min(6, Math.max(1, match[1].length));
      out.push(`<h${level}>${renderInline(match[2])}</h${level}>`);
      continue;
    }

    if (isQuote(line)) {
      closeList();
      out.push(`<blockquote>${renderInline(line.replace(/^\s*>\s?/, ''))}</blockquote>`);
      continue;
    }

    if (isListItem(line)) {
      const kind = listKind(line);
      if (list !== kind) {
        closeList();
        list = kind;
        out.push(`<${kind}>`);
      }
      out.push(`<li>${renderInline(listBody(line))}</li>`);
      continue;
    }

    closeList();
    out.push(`<p>${renderInline(line)}</p>`);
  }

  if (inCode) {
    // Unterminated fence: still render the text, never as live HTML.
    const langClass = codeLanguage ? ` class="language-${codeLanguage}"` : '';
    out.push(`<pre><code${langClass}>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  }
  closeList();
  return out.join('');
}
