const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { renderMarkdown, safeUrl } = require('../public/markdown.js');

const doc = (src) => renderMarkdown(src, { breaks: false });

test('paragraphs: breaks option controls soft-wrap joining', () => {
  assert.equal(renderMarkdown('one\ntwo'), '<p>one<br>two</p>');
  assert.equal(doc('one\ntwo'), '<p>one two</p>');
});

test('headings, hr, blockquote, code blocks', () => {
  assert.equal(doc('## Title'), '<h2>Title</h2>');
  assert.equal(doc('---'), '<hr>');
  assert.equal(doc('> a\n> b'), '<blockquote>a b</blockquote>');
  assert.equal(doc('```js\nconst x = 1;\n```'), '<pre><code class="language-js">const x = 1;</code></pre>');
});

test('document headings get unique GitHub-style ids; comments do not', () => {
  assert.equal(
    renderMarkdown('# The `foo` & bar\n## Notes\n## Notes', { breaks: false, headingIds: true }),
    '<h1 id="the-foo--bar">The <code>foo</code> &amp; bar</h1><h2 id="notes">Notes</h2><h2 id="notes-1">Notes</h2>'
  );
  assert.equal(renderMarkdown('## Notes'), '<h2>Notes</h2>');
});

test('inline: emphasis, code, strikethrough, escaping', () => {
  assert.equal(doc('**b** *i* `c` ~~s~~'), '<p><strong>b</strong> <em>i</em> <code>c</code> <del>s</del></p>');
  assert.equal(doc('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
});

test('inline: bold spanning a soft-wrapped line', () => {
  assert.equal(doc('**bold across\nlines** tail'), '<p><strong>bold across lines</strong> tail</p>');
});

test('links and images: relative and http(s) allowed, unsafe schemes blocked', () => {
  assert.equal(
    doc('[a](https://x.io) [b](sub/doc.md)'),
    '<p><a href="https://x.io" target="_blank" rel="noopener noreferrer">a</a> ' +
      '<a href="sub/doc.md" target="_blank" rel="noopener noreferrer">b</a></p>'
  );
  assert.equal(doc('![shot](img/a.png)'), '<p><img src="img/a.png" alt="shot" loading="lazy"></p>');
  assert.ok(doc('[x](javascript:alert(1))').includes('href="#"'));
  assert.ok(doc('![x](data:text/html,hi)').includes('src="#"'));
});

test('a link starting inside an image URL cannot break out of the src attribute', () => {
  // Comments render through this into the viewer page, so this was stored XSS.
  const html = doc('![a](b[)x](/onerror=alert(1)//)');
  assert.equal(html, '<p><img src="b[" alt="a" loading="lazy">x](/onerror=alert(1)//)</p>');
  // Emphasis no longer lands inside a generated URL either.
  assert.equal(doc('[t](a/_b_/c)'), '<p><a href="a/_b_/c" target="_blank" rel="noopener noreferrer">t</a></p>');
});

test('a heading containing \\r or a Unicode line separator renders instead of hanging', () => {
  assert.equal(doc('# a\rb'), '<h1>a\rb</h1>');
  assert.equal(doc('# a\u2028b\n\ntext'), '<h1>a\u2028b</h1><p>text</p>');
});

test('1 MB of unclosed links, images, fences, or list markers renders in well under a second', () => {
  // Each of these used to take quadratic time: 200 KB of "[" took 14 s.
  const n = 1 << 20;
  const cases = [
    '['.repeat(n), '[a]('.repeat(n / 4), '!['.repeat(n / 2), '![a]('.repeat(n / 5), '```' + 'a'.repeat(n),
    '- ' + ' '.repeat(n) + 'a\rb', '1. ' + ' '.repeat(n) + 'a\rb',
  ];
  for (const src of cases) {
    const start = performance.now();
    doc(src);
    const ms = performance.now() - start;
    assert.ok(ms < 1000, `${JSON.stringify(src.slice(0, 12))}… took ${Math.round(ms)} ms`);
  }
});

test('safeUrl refuses schemes browsers still read as javascript:', () => {
  // Browsers drop tabs/newlines anywhere and leading control chars or spaces.
  for (const url of ['java\tscript:alert(1)', 'java\nscript:alert(1)', ' javascript:alert(1)', '\x01javascript:alert(1)', 'JavaScript:alert(1)']) {
    assert.equal(safeUrl(url), '#', JSON.stringify(url));
  }
  for (const url of ['https://x.io/a', 'mailto:a@b.c', 'sub/doc.md', '/abs', '#heading', '?q=1']) {
    assert.equal(safeUrl(url), url);
  }
});

test('bullet list: wrapped items stay one <li>', () => {
  const html = doc('- first line\n  continues here.\n- second item');
  assert.equal(html, '<ul><li>first line continues here.</li><li>second item</li></ul>');
});

test('bullet list: chat-style breaks keep <br> inside items', () => {
  assert.equal(
    renderMarkdown('- first line\n  continues here.'),
    '<ul><li>first line<br>continues here.</li></ul>'
  );
});

test('ordered list: blank-line-separated items with continuations stay one <ol>', () => {
  const html = doc(
    '1. **First.**\n   More about first.\n\n2. **Second.**\n   More about second.'
  );
  assert.equal(
    html,
    '<ol><li><strong>First.</strong> More about first.</li>' +
      '<li><strong>Second.</strong> More about second.</li></ol>'
  );
});

test('ordered list: preserves a non-1 starting number', () => {
  assert.equal(doc('3. three\n4. four'), '<ol start="3"><li>three</li><li>four</li></ol>');
});

test('nested lists', () => {
  const html = doc('- parent\n  - child one\n  - child two\n- sibling');
  assert.equal(
    html,
    '<ul><li>parent<ul><li>child one</li><li>child two</li></ul></li><li>sibling</li></ul>'
  );
});

test('list item with its own paragraphs and code block', () => {
  const html = doc('1. lead\n\n   second para\n\n   ```\n   code\n   ```\n\n2. next');
  assert.ok(html.startsWith('<ol><li><p>lead</p><p>second para</p><pre><code>'));
  assert.ok(html.endsWith('<li>next</li></ol>'));
  assert.equal((html.match(/<ol>/g) || []).length, 1);
});

test('paragraph after a list is not swallowed by it', () => {
  assert.equal(doc('- item\n\nAfter.'), '<ul><li>item</li></ul><p>After.</p>');
});

test('tables', () => {
  const html = doc('| A | B |\n| --- | --- |\n| 1 | 2 |');
  assert.equal(
    html,
    '<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'
  );
});

test('document fixture: realistic doc keeps list structure intact', () => {
  const md = fs.readFileSync(path.join(__dirname, 'fixtures', 'document.md'), 'utf8');
  const html = doc(md);

  // One bullet list of 3 under "Component tests", one of 3 under "Which one?".
  assert.equal((html.match(/<ul>/g) || []).length, 2);
  // The two gotchas form a single ordered list numbered 1..2.
  assert.equal((html.match(/<ol>/g) || []).length, 1);
  assert.equal((html.match(/<li>/g) || []).length, 8);

  // Wrapped continuation lines belong to their items, not stray paragraphs.
  assert.ok(html.includes('<li>Run: <code>pnpm test</code> once tests exist.</li>'));
  assert.ok(!/<p>[^<]*(build plugins|tests exist|real render-loop|effects re-fire|hangs CI|integrated behavior)/.test(html));

  // Bold lead-ins inside numbered items survive, including the wrapped one.
  assert.ok(html.includes('<strong>Mocks must return referentially-stable values when the real hook memoizes.</strong>'));
  assert.ok(html.includes('<strong>Guard against infinite render loops with a render counter, not a timeout.</strong>'));
});

test('sourceMap marks top-level blocks with their source lines, past fenced code', () => {
  assert.equal(
    renderMarkdown('# T\n\npara\nwraps\n\n```\na\nb\n```\n\n- x\n- y\n  more\n\n> q', { breaks: false, sourceMap: true }),
    '<h1 data-src-lines="0-0">T</h1><p data-src-lines="2-3">para wraps</p><pre><code>a\nb</code></pre>'
      + '<ul><li data-src-lines="10-10">x</li><li data-src-lines="11-12">y more</li></ul><blockquote data-src-lines="14-14">q</blockquote>'
  );
  assert.equal(doc('para'), '<p>para</p>');
});
