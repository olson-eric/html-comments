// Minimal markdown renderer shared by the browser (comment bodies, previews)
// and the server (rendering .md documents). No dependencies; HTML in the
// source is escaped, URLs are restricted to http(s)/mailto/relative.
//
// renderMarkdown(src, opts):
//   opts.breaks — when true (default), single newlines inside a paragraph or
//   list item become <br> (chat style, used for comments). When false, wrapped
//   lines are joined with a space (document style, used for .md files).
//   opts.headingIds — when true, headings get GitHub-style slug ids so
//   documents can be linked by section (needs doc-anchors.js).
//   opts.sourceMap — when true, top-level headings, paragraphs, blockquotes,
//   and simple list items get data-src-lines="first-last" (0-based source
//   line numbers), so the visual editor can write an edited block back over
//   exactly the lines it came from.
(function (global) {
  'use strict';

  const DocAnchors = typeof module !== 'undefined' && module.exports
    ? require('./doc-anchors.js')
    : global.DocAnchors;

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  // Text content of rendered inline HTML, for heading slugs.
  function plainText(html) {
    return html.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);
  }

  // Allow relative URLs and a small scheme allowlist; anything else (javascript:,
  // data:, vbscript:, …) is neutralized.
  function safeUrl(url) {
    // Check the scheme the way browsers parse it: they drop leading control
    // characters and spaces, and tabs and newlines anywhere, so
    // "java\tscript:" is still javascript:.
    const scheme = String(url).replace(/[\t\n\r]/g, '').replace(/^[\x00-\x20]+/, '');
    if (/^(https?:|mailto:)/i.test(scheme)) return url;
    if (/^[a-z][a-z0-9+.-]*:/i.test(scheme)) return '#';
    return url;
  }

  // (?=(X))\1 matches X without backtracking into it. A plain \s+ before (.*)$
  // retried every split of a long run of spaces when a \r followed it, which
  // took quadratic time.
  const UL_ITEM = /^[-*](?=(\s+))\1(.*)$/;
  const OL_ITEM = /^(\d+)\.(?=(\s+))\2(.*)$/;
  const HR = /^(\*{3,}|-{3,}|_{3,})\s*$/;

  // Same as s.replace(/<open>\[([^\]]{min,})\]\(([^)\s]+)\)/g, (_, text, url) => fn(text, url)),
  // with open "!" for images or "" for links. That regex rescanned the rest of
  // the block from every unclosed "[", which took quadratic time. The next "]"
  // and the next ")" or space are reused while they lie ahead.
  function replaceLinks(s, open, min, fn) {
    const stops = /[)\s]/g;
    let out = '';
    let pos = 0;
    let close = -1;
    let stop = -1;
    for (let at = s.indexOf(open + '[', pos); at !== -1; at = s.indexOf(open + '[', at + 1)) {
      const text = at + open.length + 1;
      if (close < text) close = s.indexOf(']', text);
      if (close === -1) break;
      if (close - text < min || s[close + 1] !== '(') continue;
      if (stop < close + 2) {
        stops.lastIndex = close + 2;
        stop = stops.exec(s)?.index ?? s.length;
      }
      if (s[stop] !== ')' || stop === close + 2) continue;
      out += s.slice(pos, at) + fn(s.slice(text, close), s.slice(close + 2, stop));
      pos = stop + 1;
      at = stop;
    }
    return out + s.slice(pos);
  }

  function renderMarkdown(src, opts) {
    if (src == null) return '';
    // NUL marks the renderer's own placeholders below; a browser shows it as
    // U+FFFD anyway, so a document cannot forge one.
    let text = String(src).replace(/\x00/g, '\uFFFD');
    if (!text.trim()) return '';
    const breaks = !(opts && opts.breaks === false);
    const slugger = opts && opts.headingIds && DocAnchors ? DocAnchors.createSlugger() : null;

    const codeBlocks = [];
    // The language is matched atomically (see UL_ITEM): backtracking through a
    // long word after an unclosed fence took quadratic time.
    text = text.replace(/```(?=(\w*))\1\n?([\s\S]*?)```/g, (match, lang, code) => {
      const idx = codeBlocks.push({ lang, code: code.replace(/\n$/, ''), newlines: match.split('\n').length - 1 }) - 1;
      return `\x00CB${idx}\x00`;
    });

    // Fenced code collapses to a one-line placeholder, so map each working
    // line back to the source line it starts on.
    let lineStart = null;
    if (opts && opts.sourceMap) {
      lineStart = [0];
      for (const ln of text.split('\n')) {
        let extra = 0;
        ln.replace(/\x00CB(\d+)\x00/g, (_, k) => { extra += codeBlocks[+k].newlines; return ''; });
        lineStart.push(lineStart[lineStart.length - 1] + 1 + extra);
      }
    }
    const srcAttr = (top, first, last) =>
      top && lineStart ? ` data-src-lines="${lineStart[first]}-${lineStart[last + 1] - 1}"` : '';

    const inlineCodes = [];
    text = text.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = inlineCodes.push(code) - 1;
      return `\x00IC${idx}\x00`;
    });

    // Inline emphasis can span a soft-wrapped line ("do **not** reuse … its\n
    // plugins"), so run inline rules over the joined text of the whole block,
    // then apply the newline policy.
    function renderInline(raw) {
      let s = escapeHtml(raw);
      // Generated tags wait in placeholders until the end, so later rules
      // never match inside them: a link starting in an image's URL used to
      // close its src="" early and inject attributes such as onerror.
      const tags = [];
      const tag = (html) => `\x00T${tags.push(html) - 1}\x00`;
      s = replaceLinks(s, '!', 0, (alt, url) => {
        return tag(`<img src="${safeUrl(url)}" alt="${alt}" loading="lazy">`);
      });
      s = replaceLinks(s, '', 1, (txt, url) => {
        return `${tag(`<a href="${safeUrl(url)}" target="_blank" rel="noopener noreferrer">`)}${txt}${tag('</a>')}`;
      });
      s = s.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/__([^_]+?)__/g, '<strong>$1</strong>');
      s = s.replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\w)/g, '$1<em>$2</em>');
      s = s.replace(/(^|[^_\w])_([^_\n]+?)_(?!\w)/g, '$1<em>$2</em>');
      s = s.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
      s = s.replace(/\x00IC(\d+)\x00/g, (_m, idx) => `<code>${escapeHtml(inlineCodes[+idx])}</code>`);
      s = s.replace(/\x00T(\d+)\x00/g, (_m, idx) => tags[+idx]);
      return s;
    }

    function inlineBlock(blockLines) {
      return renderInline(blockLines.join('\n')).replace(/\n/g, breaks ? '<br>' : ' ');
    }

    function splitTableRow(ln) {
      let s = ln.trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|')) s = s.slice(0, -1);
      return s.split('|').map((c) => c.trim());
    }

    const isTableSeparator = (ln) =>
      /^[\s|:-]+$/.test(ln) && ln.includes('-') && ln.includes('|');

    const isBlockStart = (ln) =>
      /^(#{1,6}\s|>\s?)/.test(ln) ||
      UL_ITEM.test(ln) ||
      OL_ITEM.test(ln) ||
      HR.test(ln) ||
      /^\x00CB\d+\x00$/.test(ln);

    // A list runs until a non-blank, non-indented line that isn't another item.
    // Indented lines are continuation content of the current item (wrapped
    // text, nested lists, code blocks); blank lines only end the list when the
    // next content line doesn't belong to it.
    function parseList(lines, i, top) {
      const ordered = OL_ITEM.test(lines[i]);
      const itemRe = ordered ? OL_ITEM : UL_ITEM;
      const items = [];
      let start = 1;
      while (i < lines.length) {
        const ln = lines[i];
        const m = ln.match(itemRe);
        if (m) {
          if (ordered && !items.length) start = parseInt(m[1], 10) || 1;
          // Continuation lines are dedented by the marker width ("- " = 2,
          // "12. " = 4) so nested structures parse at the right level.
          items.push({ indent: ln.length - m[ordered ? 3 : 2].length, lines: [m[ordered ? 3 : 2]], start: i, last: i });
          i++;
          continue;
        }
        if (!items.length) break;
        if (ln.trim() === '') {
          let j = i + 1;
          while (j < lines.length && lines[j].trim() === '') j++;
          if (j < lines.length && (itemRe.test(lines[j]) || /^\s+\S/.test(lines[j]))) {
            items[items.length - 1].lines.push('');
            i++;
            continue;
          }
          break;
        }
        if (/^\s+\S/.test(ln)) {
          const item = items[items.length - 1];
          item.lines.push(ln.replace(new RegExp(`^\\s{1,${item.indent}}`), ''));
          item.last = i;
          i++;
          continue;
        }
        break;
      }
      const lis = items.map((item) => {
        const content = item.lines;
        while (content.length && content[content.length - 1].trim() === '') content.pop();
        let firstBreak = -1;
        for (let k = 1; k < content.length; k++) {
          if (content[k].trim() === '' || isBlockStart(content[k])) {
            firstBreak = k;
            break;
          }
        }
        if (firstBreak === -1) return `<li${srcAttr(top, item.start, item.last)}>${inlineBlock(content)}</li>`;
        // Tight item (nested block follows the text directly): bare lead text.
        // Loose item (blank line inside): let renderBlocks wrap paragraphs.
        if (content[firstBreak].trim() !== '') {
          return `<li>${inlineBlock(content.slice(0, firstBreak))}${renderBlocks(content.slice(firstBreak))}</li>`;
        }
        return `<li>${renderBlocks(content)}</li>`;
      });
      const tag = ordered ? 'ol' : 'ul';
      const startAttr = ordered && start !== 1 ? ` start="${start}"` : '';
      return { html: `<${tag}${startAttr}>${lis.join('')}</${tag}>`, next: i };
    }

    function renderBlocks(lines, top) {
      const out = [];
      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        let m;

        if ((m = line.match(/^\x00CB(\d+)\x00$/))) {
          const cb = codeBlocks[+m[1]];
          const langClass = cb.lang ? ` class="language-${escapeHtml(cb.lang)}"` : '';
          out.push(`<pre><code${langClass}>${escapeHtml(cb.code)}</code></pre>`);
          i++;
          continue;
        }

        // dotAll: isBlockStart treats \r, U+2028 and U+2029 in a heading as part
        // of the line, so this must too, or the line is never consumed.
        if ((m = line.match(/^(#{1,6})\s+(.*)$/s))) {
          const inner = renderInline(m[2]);
          const id = slugger && slugger.slug(plainText(inner));
          const idAttr = id ? ` id="${escapeHtml(id)}"` : '';
          out.push(`<h${m[1].length}${idAttr}${srcAttr(top, i, i)}>${inner}</h${m[1].length}>`);
          i++;
          continue;
        }

        if (HR.test(line)) {
          out.push('<hr>');
          i++;
          continue;
        }

        if (/^>\s?/.test(line)) {
          const first = i;
          const block = [];
          while (i < lines.length && /^>\s?/.test(lines[i])) {
            block.push(lines[i].replace(/^>\s?/, ''));
            i++;
          }
          out.push(`<blockquote${srcAttr(top, first, i - 1)}>${inlineBlock(block)}</blockquote>`);
          continue;
        }

        if (UL_ITEM.test(line) || OL_ITEM.test(line)) {
          const list = parseList(lines, i, top);
          out.push(list.html);
          i = list.next;
          continue;
        }

        if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
          const head = splitTableRow(line);
          i += 2;
          const rows = [];
          while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
            rows.push(splitTableRow(lines[i]));
            i++;
          }
          const thead = `<thead><tr>${head.map((c) => `<th>${renderInline(c)}</th>`).join('')}</tr></thead>`;
          const tbody = rows.length
            ? `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`).join('')}</tbody>`
            : '';
          out.push(`<table>${thead}${tbody}</table>`);
          continue;
        }

        if (line.trim() === '') {
          i++;
          continue;
        }

        const first = i;
        const para = [];
        while (i < lines.length && lines[i].trim() !== '' && !isBlockStart(lines[i])) {
          para.push(lines[i]);
          i++;
        }
        out.push(`<p${srcAttr(top, first, i - 1)}>${inlineBlock(para)}</p>`);
      }

      return out.join('');
    }

    return renderBlocks(text.split('\n'), true);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { renderMarkdown, safeUrl };
  } else {
    global.renderMarkdown = renderMarkdown;
    global.safeUrl = safeUrl;
  }
})(typeof window !== 'undefined' ? window : globalThis);
