// Everything the viewer does inside the framed page: highlights, selections,
// image regions, dark page, headings, links, and scrolling. The viewer drives
// it with handle(cmd, args) and hears back through emit(event, data).
//
// A page without scripts shares the app's origin, so the viewer creates the
// agent itself on the frame's document and calls it directly. A page with
// scripts runs them in a sandbox with no origin (see /raw/?hc-frame), where
// the server inlines this file and the agent talks to the viewer over
// postMessage. There the page's own scripts can call or imitate the agent, so
// the viewer treats every event and result as untrusted input.
(function (global) {
  'use strict';

  const STYLE = `
    .hc-highlight { background: rgba(255, 213, 79, 0.55); border-bottom: 2px solid rgba(255, 152, 0, 0.7); cursor: pointer; transition: background 0.15s; }
    .hc-highlight.hc-resolved { background: rgba(200, 200, 200, 0.25); border-bottom: 2px solid rgba(120, 120, 120, 0.4); }
    .hc-highlight.hc-active { background: rgba(255, 152, 0, 0.6); }
    svg .hc-highlight { fill: #6b4a00; stroke: rgba(255, 213, 79, 0.9); stroke-width: 3px; paint-order: stroke; stroke-linejoin: round; }
    svg .hc-highlight.hc-resolved { fill: inherit; stroke: rgba(150, 150, 150, 0.45); }
    svg .hc-highlight.hc-active { stroke: rgba(255, 152, 0, 0.9); }
    img { cursor: crosshair; }
    .hc-nearest { display: inline-block; margin: 0 4px; padding: 0 5px; border: 1.5px dashed #dc2626; border-radius: 999px; background: rgba(254, 226, 226, 0.85); color: #991b1b; font: 600 10px/1.5 system-ui, sans-serif; text-indent: 0; vertical-align: 0.15em; cursor: pointer; user-select: none; }
    .hc-nearest::after { content: 'removed text'; }
    .hc-nearest.hc-resolved { border-color: rgba(120, 120, 120, 0.6); background: rgba(220, 220, 220, 0.6); color: #555; }
    .hc-nearest.hc-active { border-style: solid; box-shadow: 0 0 0 2px rgba(220, 38, 38, 0.25); }
    .hc-image-region { position: fixed; z-index: 2147483646; box-sizing: border-box; border: 2px solid rgba(255, 152, 0, 0.9); background: rgba(255, 213, 79, 0.25); border-radius: 2px; cursor: pointer; transition: background 0.15s, border-color 0.15s; }
    .hc-image-region:hover { background: rgba(255, 213, 79, 0.4); }
    .hc-image-region.hc-resolved { border-color: rgba(130, 130, 130, 0.55); background: rgba(200, 200, 200, 0.15); }
    .hc-image-region.hc-active { border-color: #2563eb; box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.2); background: rgba(255, 213, 79, 0.35); }
    .hc-image-region-draft { position: fixed; z-index: 2147483647; box-sizing: border-box; border: 2px dashed #2563eb; background: rgba(37, 99, 235, 0.12); pointer-events: none; }
    body { padding-bottom: 4rem; }
    ::highlight(hc-link-target) { background-color: rgba(37, 99, 235, 0.22); text-decoration: underline 2px rgba(37, 99, 235, 0.8); }
    .hc-link-flash { animation: hc-link-flash 1.8s ease-out; }
    @keyframes hc-link-flash { from { background-color: rgba(37, 99, 235, 0.18); } to { background-color: transparent; } }
    .hc-heading-link { margin-left: 0.35em; color: #8c959f !important; font-weight: 400; text-decoration: none !important; opacity: 0; transition: opacity 0.15s; cursor: pointer; user-select: none; }
    .hc-heading-link::before { content: '¶'; }
    :is(h1, h2, h3, h4, h5, h6):hover > .hc-heading-link, .hc-heading-link:focus-visible { opacity: 1; }
  `;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const LINK_HIGHLIGHT = 'hc-link-target';

  function create(doc, emit, DocAnchors) {
    const win = doc.defaultView;
    let regions = []; // painted region comments: { id, anchor, resolved }
    let linkTarget = null;
    let draftRegionEl = null;
    let suppressImageClick = false;

    // A page's scripts can change its text after load (a tab, a menu, a
    // rebuilt card), so the viewer re-resolves its highlights then. Changes
    // the agent makes itself are made with the watcher off.
    let changeTimer = null;
    const watcher = new win.MutationObserver(() => {
      clearTimeout(changeTimer);
      changeTimer = setTimeout(() => emit('changed', null), 150);
    });
    const watch = () => watcher.observe(doc.body, { childList: true, subtree: true, characterData: true });
    function quietly(fn) {
      watcher.disconnect();
      try {
        return fn();
      } finally {
        watch();
      }
    }

    // ----- Text and offsets -----
    function collectText(root) {
      let out = '';
      const walker = doc.createTreeWalker(root, 4 /* SHOW_TEXT */, null);
      let n;
      while ((n = walker.nextNode())) out += n.nodeValue;
      return out;
    }

    function textOffsetOf(node, offset, root) {
      if (node !== root && !root.contains(node)) return -1;
      const range = doc.createRange();
      try {
        range.setStart(root, 0);
        range.setEnd(node, offset);
      } catch {
        return -1;
      }
      return collectText(range.cloneContents()).length;
    }

    function serializeRange(range, root) {
      const startIdx = textOffsetOf(range.startContainer, range.startOffset, root);
      const endIdx = textOffsetOf(range.endContainer, range.endOffset, root);
      if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) return null;
      const fullText = collectText(root);
      return {
        startIdx,
        length: endIdx - startIdx,
        quote: fullText.slice(startIdx, endIdx),
        contextBefore: fullText.slice(Math.max(0, startIdx - 40), startIdx),
        contextAfter: fullText.slice(endIdx, endIdx + 40),
      };
    }

    function rangeFromOffsets(root, startIdx, endIdx) {
      const walker = doc.createTreeWalker(root, 4, null);
      const range = doc.createRange();
      let total = 0;
      let started = false;
      let n;
      while ((n = walker.nextNode())) {
        const end = total + n.nodeValue.length;
        if (!started && startIdx < end) {
          range.setStart(n, startIdx - total);
          started = true;
        }
        if (started && endIdx <= end) {
          range.setEnd(n, endIdx - total);
          return range;
        }
        total = end;
      }
      return null;
    }

    // ----- Headings and scrolling -----
    function documentHeadings() {
      return Array.from(doc.querySelectorAll('h1, h2, h3, h4, h5, h6'));
    }

    const headingList = () => documentHeadings().map((h) => ({ id: h.id, text: h.textContent }));

    // The section being read: the last heading above the top quarter of the
    // frame. Nothing while the document is scrolled to the very top.
    function headingInView() {
      if (win.scrollY < 1) return null;
      let current = null;
      for (const heading of documentHeadings()) {
        if (!heading.id) continue;
        const rect = heading.getBoundingClientRect();
        if (!rect.height) continue;
        if (rect.top > win.innerHeight / 4) break;
        current = heading;
      }
      return current;
    }

    // Where the reader is, so a reload puts them back in the same section: the
    // heading by id, else by position when the outline kept its length, else
    // by its closest text.
    function captureScroll() {
      const headings = documentHeadings();
      const heading = headingInView();
      return {
        scrollY: win.scrollY,
        heading: heading && {
          id: heading.id,
          index: headings.indexOf(heading),
          count: headings.length,
          top: heading.getBoundingClientRect().top,
        },
      };
    }

    function restoreScroll(saved) {
      if (!saved) return;
      if (saved.heading) {
        const headings = documentHeadings();
        let heading = headings.find((h) => h.id === saved.heading.id);
        if (!heading && headings.length === saved.heading.count) heading = headings[saved.heading.index];
        if (!heading) {
          const match = DocAnchors.matchHeading(String(saved.heading.id), headingList());
          heading = match && headings[match.index];
        }
        if (heading) {
          win.scrollBy(0, heading.getBoundingClientRect().top - Number(saved.heading.top || 0));
          return;
        }
      }
      win.scrollTo(0, Number(saved.scrollY) || 0);
    }

    // Give headings without an id a GitHub-style slug, and a ¶ link that copies
    // a link to the section. The link has no text node, so offsets don't move.
    function decorateHeadings() {
      const slugger = DocAnchors.createSlugger(Array.from(doc.querySelectorAll('[id]'), (el) => el.id));
      for (const heading of documentHeadings()) {
        if (!heading.id) {
          const slug = slugger.slug(heading.textContent);
          if (!slug) continue;
          heading.id = slug;
        }
        const link = doc.createElement('a');
        link.className = 'hc-heading-link';
        link.href = `#${DocAnchors.idFragment(heading.id)}`;
        link.title = 'Copy link to this section';
        link.setAttribute('aria-label', 'Copy link to this section');
        heading.appendChild(link);
      }
    }

    // Whether the viewer should handle an in-document "#…" link itself rather
    // than leaving it to the document (which may use the hash for routing).
    function isViewerFragment(hash) {
      const fragment = DocAnchors.parseFragment(hash);
      if (!fragment) return false;
      if (fragment.type !== 'id') return true;
      if (doc.getElementById(fragment.id) || doc.getElementsByName(fragment.id).length) return true;
      return !!DocAnchors.matchHeading(fragment.id, headingList());
    }

    function goToId(id, smooth) {
      let el = doc.getElementById(id) || doc.getElementsByName(id)[0];
      let status = 'found';
      if (!el) {
        const match = DocAnchors.matchHeading(id, headingList());
        if (match) {
          el = documentHeadings()[match.index];
          if (!match.exact) status = 'closest';
        }
      }
      if (!el) {
        // Not a section we know; the document may route on its own hash.
        win.location.hash = id;
        return doc.getElementById(id) ? 'routed' : 'missing';
      }
      el.scrollIntoView({ block: 'start', behavior: smooth ? 'smooth' : 'auto' });
      el.classList.remove('hc-link-flash');
      void el.offsetWidth; // restart the animation when linking to the same element twice
      el.classList.add('hc-link-flash');
      return status;
    }

    // ----- Link target (#q= links) -----
    // Painted with the CSS Custom Highlight API so the DOM and offsets stay put.
    function paintLinkTarget() {
      if (!linkTarget) return null;
      const range = rangeFromOffsets(doc.body, linkTarget.startIdx, linkTarget.startIdx + linkTarget.length);
      if (!range) return null;
      if (win.CSS && win.CSS.highlights && win.Highlight) {
        win.CSS.highlights.set(LINK_HIGHLIGHT, new win.Highlight(range));
      } else {
        const sel = doc.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return range;
    }

    function clearLinkTarget() {
      linkTarget = null;
      if (win.CSS && win.CSS.highlights) win.CSS.highlights.delete(LINK_HIGHLIGHT);
    }

    // ----- Highlights -----
    function clearHighlights() {
      for (const span of Array.from(doc.querySelectorAll('.hc-highlight'))) {
        const parent = span.parentNode;
        while (span.firstChild) parent.insertBefore(span.firstChild, span);
        parent.removeChild(span);
      }
      doc.querySelectorAll('.hc-nearest, .hc-image-region').forEach((el) => el.remove());
      doc.body.normalize();
    }

    function wrapTextNodeRange(node, start, end, id, resolved) {
      const text = node.nodeValue;
      const before = text.slice(0, start);
      const after = text.slice(end);
      // Inside inline SVG an HTML <span> is foreign content the SVG renderer
      // won't draw, which makes the wrapped text vanish, so use a <tspan>.
      const span = node.parentNode.namespaceURI === SVG_NS ? doc.createElementNS(SVG_NS, 'tspan') : doc.createElement('span');
      // setAttribute: on SVG elements className is read-only.
      span.setAttribute('class', 'hc-highlight' + (resolved ? ' hc-resolved' : ''));
      span.dataset.commentId = id;
      span.textContent = text.slice(start, end);
      const parent = node.parentNode;
      if (before) parent.insertBefore(doc.createTextNode(before), node);
      parent.insertBefore(span, node);
      if (after) parent.insertBefore(doc.createTextNode(after), node);
      parent.removeChild(node);
    }

    function applyHighlight(h) {
      const endIdx = h.startIdx + h.length;
      const walker = doc.createTreeWalker(doc.body, 4, null);
      const wraps = [];
      let total = 0;
      let n;
      while ((n = walker.nextNode())) {
        const nodeStart = total;
        total += n.nodeValue.length;
        if (total <= h.startIdx || nodeStart >= endIdx) continue;
        const s = Math.max(0, h.startIdx - nodeStart);
        const e = Math.min(n.nodeValue.length, endIdx - nodeStart);
        if (s < e) wraps.push({ node: n, s, e });
      }
      for (const w of wraps) wrapTextNodeRange(w.node, w.s, w.e, h.id, h.resolved);
    }

    // A comment whose text was removed gets a marker where it most likely was.
    function insertNearestMarker(m) {
      const walker = doc.createTreeWalker(doc.body, 4, null);
      let total = 0;
      let target = null;
      let offset = 0;
      let n;
      while ((n = walker.nextNode())) {
        const end = total + n.nodeValue.length;
        target = n;
        offset = Math.min(n.nodeValue.length, Math.max(0, m.startIdx - total));
        if (m.startIdx < end) break;
        total = end;
      }
      const marker = doc.createElement('span');
      marker.className = 'hc-nearest' + (m.resolved ? ' hc-resolved' : '');
      marker.dataset.commentId = m.id;
      marker.title = `Commented text was removed: “${m.quote}”`;
      if (!target) return doc.body.appendChild(marker);
      // Text inside SVG, scripts, or form fields can't host an HTML element.
      const host = target.parentNode.closest('svg, script, style, textarea, title');
      if (host) return host.parentNode.insertBefore(marker, host);
      target.parentNode.insertBefore(marker, offset ? target.splitText(offset) : target);
    }

    function inlineImageForAnchor(anchor) {
      const images = Array.from(doc.images);
      const indexed = images[anchor.imageIndex];
      if (indexed && indexed.getAttribute('src') === anchor.imageSrc) return indexed;
      const matching = images.filter((image) => image.getAttribute('src') === anchor.imageSrc);
      return matching[anchor.imageOccurrence || 0] || null;
    }

    function positionInlineRegion(el, image, box) {
      const rect = image.getBoundingClientRect();
      el.style.left = `${rect.left + box.x * rect.width}px`;
      el.style.top = `${rect.top + box.y * rect.height}px`;
      el.style.width = `${box.w * rect.width}px`;
      el.style.height = `${box.h * rect.height}px`;
    }

    function positionRegions() {
      for (const el of doc.querySelectorAll('.hc-image-region')) {
        const r = regions.find((candidate) => candidate.id === el.dataset.commentId);
        const image = r && inlineImageForAnchor(r.anchor);
        if (image) positionInlineRegion(el, image, r.anchor);
      }
    }

    // Paints what the viewer resolved; returns the region comments whose
    // image isn't in the page.
    function paint({ highlights, markers, regions: regionList, active, link }) {
      clearHighlights();
      regions = regionList;
      const missingRegions = [];
      for (const r of regionList) {
        const image = inlineImageForAnchor(r.anchor);
        if (!image) {
          missingRegions.push(r.id);
          continue;
        }
        const el = doc.createElement('div');
        el.className = 'hc-image-region' + (r.resolved ? ' hc-resolved' : '');
        el.dataset.commentId = r.id;
        positionInlineRegion(el, image, r.anchor);
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          emit('activate', r.id);
        });
        doc.body.appendChild(el);
      }
      for (const h of [...highlights].sort((a, b) => a.startIdx - b.startIdx)) applyHighlight(h);
      // Markers add no text, so the offsets above stay valid while inserting them.
      for (const m of markers) insertNearestMarker(m);
      setActive(active, false);
      linkTarget = link;
      paintLinkTarget();
      return { missingRegions };
    }

    function setActive(id, scroll) {
      doc.querySelectorAll('.hc-active').forEach((el) => el.classList.remove('hc-active'));
      if (!id) return;
      const target = Array.from(doc.querySelectorAll('.hc-highlight, .hc-nearest, .hc-image-region')).find((el) => el.dataset.commentId === id);
      if (!target) return;
      target.classList.add('hc-active');
      if (!scroll) return;
      const region = regions.find((r) => r.id === id);
      const image = region && inlineImageForAnchor(region.anchor);
      (image || target).scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    // Best-effort dark rendering: invert the page and re-invert media so they
    // keep their colors. A heuristic, not a real theme.
    function setDark(on) {
      const STYLE_ID = 'hc-dark-page';
      let style = doc.getElementById(STYLE_ID);
      if (!on) {
        if (style) style.remove();
        return;
      }
      if (!style) {
        style = doc.createElement('style');
        style.id = STYLE_ID;
        (doc.head || doc.documentElement).appendChild(style);
      }
      style.textContent = `
        html { background-color: #ffffff !important; filter: invert(0.92) hue-rotate(180deg); }
        img, picture, video, canvas, svg, iframe, embed, object,
        [style*="background-image"], [style*="background: url"], [style*="background:url"] {
          filter: invert(1) hue-rotate(180deg) !important;
        }
      `;
    }

    function linkTargetNow() {
      const sel = doc.getSelection();
      const selection = sel && !sel.isCollapsed && sel.toString().trim() ? serializeRange(sel.getRangeAt(0), doc.body) : null;
      const heading = headingInView();
      return { selection, heading: heading && { id: heading.id, text: heading.textContent.trim() } };
    }

    // ----- Events from the reader -----
    function onSelection() {
      const sel = doc.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) return emit('selection', null);
      const range = sel.getRangeAt(0);
      const anchor = serializeRange(range, doc.body);
      if (!anchor) return emit('selection', null);
      const r = range.getBoundingClientRect();
      emit('selection', { anchor, left: r.left, bottom: r.bottom });
    }

    function clearDraftRegion() {
      if (draftRegionEl) {
        draftRegionEl.remove();
        draftRegionEl = null;
      }
    }

    function dragBox(drag, e) {
      const { rect } = drag;
      const x1 = Math.min(Math.max(e.clientX - rect.left, 0), rect.width);
      const y1 = Math.min(Math.max(e.clientY - rect.top, 0), rect.height);
      return {
        x: Math.min(drag.x0, x1) / rect.width,
        y: Math.min(drag.y0, y1) / rect.height,
        w: Math.abs(x1 - drag.x0) / rect.width,
        h: Math.abs(y1 - drag.y0) / rect.height,
      };
    }

    function setupImageRegions() {
      let drag = null;
      doc.addEventListener('dragstart', (e) => {
        if (e.target.closest && e.target.closest('img')) e.preventDefault();
      });
      doc.addEventListener('mousedown', (e) => {
        const image = e.target.closest && e.target.closest('img');
        if (e.button !== 0 || !image) return;
        const rect = image.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        emit('selection', null);
        quietly(clearDraftRegion);
        drag = { image, x0: e.clientX - rect.left, y0: e.clientY - rect.top, rect };
      });
      doc.addEventListener('mousemove', (e) => {
        if (!drag) return;
        const box = dragBox(drag, e);
        if (!draftRegionEl) {
          e.preventDefault();
          draftRegionEl = doc.createElement('div');
          draftRegionEl.className = 'hc-image-region-draft';
          quietly(() => doc.body.appendChild(draftRegionEl));
        }
        positionInlineRegion(draftRegionEl, drag.image, box);
      });
      doc.addEventListener('mouseup', (e) => {
        if (!drag) return;
        const box = dragBox(drag, e);
        const { image, rect } = drag;
        drag = null;
        if (box.w * rect.width < 8 || box.h * rect.height < 8) {
          quietly(clearDraftRegion);
          return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        suppressImageClick = true;
        setTimeout(() => { suppressImageClick = false; }, 0);
        positionInlineRegion(draftRegionEl, image, box);
        const images = Array.from(doc.images);
        const imageSrc = image.getAttribute('src') || '';
        const imageRect = image.getBoundingClientRect();
        emit('region', {
          anchor: {
            type: 'region',
            x: box.x,
            y: box.y,
            w: box.w,
            h: box.h,
            imageSrc,
            imageIndex: images.indexOf(image),
            imageOccurrence: images.filter((candidate) => candidate.getAttribute('src') === imageSrc).indexOf(image),
            imageWidth: image.naturalWidth,
            imageHeight: image.naturalHeight,
          },
          left: imageRect.left + box.x * imageRect.width,
          bottom: imageRect.top + (box.y + box.h) * imageRect.height,
        });
      });
      doc.addEventListener('scroll', positionRegions, true);
      win.addEventListener('resize', positionRegions);
      doc.addEventListener('load', (e) => {
        if (e.target.tagName === 'IMG') emit('imageLoad', null);
      }, true);
    }

    function onClick(e) {
      if (suppressImageClick) {
        suppressImageClick = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const link = e.target.closest && e.target.closest('a[href]');
      if (link) {
        const href = link.getAttribute('href');
        if (link.classList.contains('hc-heading-link')) {
          e.preventDefault();
          const heading = link.parentElement;
          emit('sectionLink', { id: heading.id, text: heading.textContent.trim() });
          return;
        }
        // In-page "#…" links update the viewer URL; fragments the viewer
        // doesn't recognize are left to the document, which may route on them.
        if (href && href.startsWith('#')) {
          if (isViewerFragment(href)) {
            e.preventDefault();
            emit('fragment', href);
          }
          return;
        }
        if (href) {
          e.preventDefault();
          emit('link', { url: link.href, newTab: e.metaKey || e.ctrlKey });
        }
        return;
      }
      const span = e.target.closest && e.target.closest('.hc-highlight, .hc-nearest');
      if (span) {
        emit('activate', span.dataset.commentId);
      } else {
        clearLinkTarget();
        emit('activate', null);
      }
    }

    // Frame clicks don't bubble to the viewer, which closes its menus on them.
    doc.addEventListener('click', () => emit('click', null), true);
    const style = doc.createElement('style');
    style.textContent = STYLE;
    (doc.head || doc.documentElement).appendChild(style);
    decorateHeadings();
    watch();
    setupImageRegions();
    doc.addEventListener('mouseup', onSelection);
    doc.addEventListener('keyup', onSelection);
    doc.addEventListener('click', onClick);

    const commands = {
      text: () => collectText(doc.body),
      paint: (args) => quietly(() => paint(args)),
      setActive: ({ id, scroll }) => setActive(id, scroll),
      dark: (on) => setDark(on),
      clearDraft: () => quietly(clearDraftRegion),
      clearLinkTarget: () => clearLinkTarget(),
      showLinkTarget: ({ startIdx, length, smooth }) => {
        linkTarget = { startIdx, length };
        const range = paintLinkTarget();
        const node = range && range.startContainer;
        const el = node && (node.nodeType === 3 ? node.parentElement : node);
        if (el) el.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
        return !!el;
      },
      goToId: ({ id, smooth }) => goToId(id, smooth),
      captureScroll,
      restoreScroll,
      linkTarget: linkTargetNow,
    };
    return {
      handle(cmd, args) {
        return Object.prototype.hasOwnProperty.call(commands, cmd) ? commands[cmd](args) : undefined;
      },
    };
  }

  // In a sandboxed page: talk to the viewer that framed it, identified by the
  // per-load key it put in the URL.
  function connect() {
    const key = new URLSearchParams(location.search).get('hc-frame');
    if (!key || window.parent === window) return;
    const parent = window.parent;
    const send = (msg) => parent.postMessage({ hc: key, ...msg }, '*');
    let agent = null;
    window.addEventListener('message', (e) => {
      if (e.source !== parent || !agent || !e.data || e.data.hc !== key) return;
      let result;
      try {
        result = agent.handle(e.data.cmd, e.data.args);
      } catch {}
      send({ reply: e.data.id, result: result === undefined ? null : result });
    });
    // After the page's own scripts have built it.
    const start = () => {
      agent = create(document, (event, data) => send({ event, data }), global.DocAnchors);
      send({ event: 'ready', data: null });
    };
    if (document.readyState === 'complete') start();
    else window.addEventListener('load', start, { once: true });
  }

  const api = { create, connect };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.PageAgent = api;
})(typeof window !== 'undefined' ? window : globalThis);
