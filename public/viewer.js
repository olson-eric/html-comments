// The viewer lives at <app-root>/v/<doc-path>, where <doc-path> is the file's
// extension-free path relative to the served root. The server injects a
// <base href> pointing at the app root (which honors the BASE_PATH env var),
// so every relative URL here — fetches, links, iframe src — resolves against
// it regardless of how deep the doc path nests.
const appRoot = new URL('.', document.baseURI).pathname;
const filePath = location.pathname.startsWith(`${appRoot}v/`)
  ? decodeURIComponent(location.pathname.slice(appRoot.length + 2))
  : '';
const apiQS = `?path=${encodeURIComponent(filePath)}`;
const frame = document.getElementById('page-frame');
const imageStage = document.getElementById('image-stage');
const pageImage = document.getElementById('page-image');
const imageOverlay = document.getElementById('image-overlay');
const videoStage = document.getElementById('video-stage');
const pageVideo = document.getElementById('page-video');
const pdfStage = document.getElementById('pdf-stage');
const pdfPages = document.getElementById('pdf-pages');
const pdfLoading = document.getElementById('pdf-loading');
const commentsList = document.getElementById('comments-list');
const filterSelect = document.getElementById('filter');
const popover = document.getElementById('add-comment-popover');
const composerTemplate = document.getElementById('composer-template');
const authorInput = document.getElementById('author');
const sendToAgentBtn = document.getElementById('send-to-agent');
const agentStatus = document.getElementById('agent-status');
// Last /api/agent/status result, plus an error from the last dispatch, if any.
const agentDispatch = { waiting: false, queued: 0, sentIds: new Set(), note: '' };
const nameDialog = document.getElementById('name-dialog');
const nameForm = document.getElementById('name-form');
const nameInput = document.getElementById('name-input');
const commentSidebar = document.getElementById('comment-sidebar');
const toggleCommentsBtn = document.getElementById('toggle-comments');
const closeCommentsBtn = document.getElementById('close-comments');
const pagePane = document.querySelector('.page-pane');
const narrowViewer = matchMedia('(max-width: 800px)');
narrowViewer.addEventListener('change', () => {
  pagePane.inert = narrowViewer.matches && !commentSidebar.hidden;
});

function setCommentsOpen(open) {
  commentSidebar.hidden = !open;
  pagePane.inert = narrowViewer.matches && open;
  document.querySelector('.viewer-main').classList.toggle('comments-collapsed', !open);
  toggleCommentsBtn.setAttribute('aria-expanded', String(open));
  localStorage.setItem('hc:commentsCollapsed', open ? '0' : '1');
  if (!open && commentSidebar.contains(document.activeElement)) toggleCommentsBtn.focus();
}

setCommentsOpen(localStorage.getItem('hc:commentsCollapsed') !== '1');
toggleCommentsBtn.addEventListener('click', () => setCommentsOpen(commentSidebar.hidden));
closeCommentsBtn.addEventListener('click', () => setCommentsOpen(false));

authorInput.value = localStorage.getItem('hc:author') || '';
authorInput.addEventListener('input', () => localStorage.setItem('hc:author', authorInput.value));
nameDialog.addEventListener('cancel', (e) => e.preventDefault());
nameForm.addEventListener('submit', (e) => {
  const name = nameInput.value.trim();
  if (!name) {
    e.preventDefault();
    nameInput.setCustomValidity('Enter your name');
    nameInput.reportValidity();
    return;
  }
  nameInput.setCustomValidity('');
  authorInput.value = name;
  localStorage.setItem('hc:author', name);
});
nameInput.addEventListener('input', () => nameInput.setCustomValidity(''));

// Names the reviewer on writes whose body has no author field, so their
// change-feed events carry it on deployments without an identity header.
// Percent-encoded because header values must be Latin-1.
function authorHeaders() {
  const name = authorInput.value.trim();
  return name ? { 'X-Author': encodeURIComponent(name) } : {};
}

// When the deployment trusts an auth proxy's identity header, the server
// stamps authorship itself; show the signed-in name and lock the field.
// Sharing controls only make sense with a verified identity, so the Share
// button appears alongside.
let signedInUser = null;
fetch('api/root')
  .then((r) => r.json())
  .then(({ identity }) => {
    if (identity && identity.user) {
      signedInUser = identity.user;
      authorInput.value = identity.user;
      authorInput.disabled = true;
      authorInput.title = 'Signed in through your organization';
      initShare();
      // Owner-only docs show comment actions by author, which needs the name.
      if (state.meta && state.meta.mutations === 'owner') renderSidebar();
    } else if (!authorInput.value.trim()) {
      nameDialog.showModal();
      nameInput.focus();
    }
  })
  .catch(() => {});

const hideResolvedToggle = document.getElementById('hide-resolved');
hideResolvedToggle.checked = localStorage.getItem('hc:hideResolved') === '1';
hideResolvedToggle.addEventListener('change', () => {
  localStorage.setItem('hc:hideResolved', hideResolvedToggle.checked ? '1' : '0');
  renderHighlights();
});

const darkPageToggle = document.getElementById('dark-page');
darkPageToggle.checked = localStorage.getItem('hc:darkPage') === '1';
darkPageToggle.addEventListener('change', () => {
  localStorage.setItem('hc:darkPage', darkPageToggle.checked ? '1' : '0');
  applyDarkPage();
});

let state = { meta: null, comments: [], deletedComments: [], pendingAnchor: null, activeCommentId: null, reattachCommentId: null };

const POLL_COMMENTS_MS = 5000;
const POLL_DOC_MS = 15000;
// How long a page with scripts gets to write its text before the viewer
// reports which comment anchors it found.
const ANCHOR_REPORT_DELAY_MS = 2000;
let lastCommentsEtag = null;
let lastDocModifiedAt = null;
let anchorReportTimer = null;

const copyLinkBtn = document.getElementById('copy-link');
let copyResetTimer = null;

const exportBtn = document.getElementById('export-btn');
const exportMenu = document.getElementById('export-menu');
const exportRaw = document.getElementById('export-raw');
const exportPdf = document.getElementById('export-pdf');
const editDocumentBtn = document.getElementById('edit-document');
const editorStage = document.getElementById('editor-stage');
const editorTitle = document.getElementById('editor-title');
const editorStatus = document.getElementById('editor-status');
const editorSource = document.getElementById('document-source');
const editorFrame = document.getElementById('editor-frame');
const editorSave = document.getElementById('editor-save');
const editorCancel = document.getElementById('editor-cancel');
const editorModeBtn = document.getElementById('editor-mode');
const formatBar = document.getElementById('format-bar');
const formatBlock = document.getElementById('format-block');
const formatHint = document.getElementById('format-hint');
const linkPopover = document.getElementById('link-popover');
let editorOriginal = '';
// Reading position when the editor opened, restored after a save reloads the frame.
let editorFrameScroll = null;
let editorModifiedAt = null;
// Visual editing state. Each editable block in the editor frame carries
// data-hc-id (its index in richRanges, the source range it came from);
// blocks split off it with Enter carry data-hc-from with the same index.
// Only ranges in richDirty are rewritten on save.
let richBase = '';
let richRanges = [];
let richDirty = new Set();
let richActive = null;
let richRange = null; // last selection in the frame, restored before a toolbar command
let richLink = null; // { a, editing } while the caret is in a link
let sourceMode = false;
let statusTimer = null;

editDocumentBtn.addEventListener('click', openEditor);
editorCancel.addEventListener('click', () => closeEditor(true));
editorSave.addEventListener('click', saveDocument);
editorModeBtn.addEventListener('click', toggleSourceMode);
editorSource.addEventListener('input', updateEditorStatus);
editorSource.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const start = editorSource.selectionStart;
    editorSource.setRangeText('  ', start, editorSource.selectionEnd, 'end');
    editorSource.dispatchEvent(new Event('input'));
  }
});
formatBar.addEventListener('mousedown', (e) => {
  // Keep the selection in the document when a format button is pressed.
  if (e.target.closest('button')) e.preventDefault();
});
formatBar.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-format]');
  if (btn) applyFormat(btn.dataset.format);
});
formatBlock.addEventListener('change', () => retypeBlock(formatBlock.value));
linkPopover.addEventListener('mousedown', (e) => {
  if (e.target.closest('button')) e.preventDefault();
});
linkPopover.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-link]');
  if (btn) linkAction(btn.dataset.link);
});
linkPopover.addEventListener('input', (e) => {
  if (e.target.matches('input')) e.target.removeAttribute('aria-invalid');
});
linkPopover.addEventListener('keydown', (e) => {
  if (!e.target.matches('input')) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    linkAction('apply');
  } else if (e.key === 'Escape') {
    e.preventDefault();
    linkAction('cancel');
  }
});
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && !editorStage.hidden) {
    e.preventDefault();
    saveDocument();
  }
});
window.addEventListener('beforeunload', (e) => {
  if (editorStage.hidden || currentSource() === editorOriginal) return;
  e.preventDefault();
  e.returnValue = '';
});

exportBtn.addEventListener('click', () => {
  const opening = exportMenu.hidden;
  exportMenu.hidden = !opening;
  exportBtn.setAttribute('aria-expanded', String(opening));
  if (opening) exportMenu.querySelector('[role="menuitem"]').focus();
});

exportRaw.addEventListener('click', closeExportMenu);
exportPdf.addEventListener('click', exportToPdf);
document.getElementById('copy-agent-instructions').addEventListener('click', async () => {
  closeExportMenu();
  if (!state.meta) return;
  flash((await copyText(agentInstructions())) ? 'Agent instructions copied' : 'Could not copy agent instructions');
});

document.addEventListener('click', (e) => {
  if (!exportMenu.hidden && !e.target.closest('.export-wrap')) closeExportMenu();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !exportMenu.hidden) {
    closeExportMenu();
    exportBtn.focus();
  }
});

function closeExportMenu() {
  exportMenu.hidden = true;
  exportBtn.setAttribute('aria-expanded', 'false');
}

function exportToPdf() {
  closeExportMenu();
  const printWindow = window.open(docUrl(), '_blank');
  if (!printWindow) {
    flash('Allow pop-ups to export this artifact as PDF');
    return;
  }
  printWindow.addEventListener('load', () => {
    // Browser image documents otherwise print at their intrinsic size. Keep
    // large image artifacts within the printable page while preserving ratio.
    if (isImageDoc()) {
      const style = printWindow.document.createElement('style');
      style.textContent = '@page { margin: 0.5in; } body { margin: 0; text-align: center; } img { max-width: 100%; height: auto; }';
      printWindow.document.head.appendChild(style);
    }
    printWindow.focus();
    printWindow.print();
  }, { once: true });
}

copyLinkBtn.addEventListener('click', copyLink);

// Copy link points at what you're looking at: the selected text, else the
// active comment, else the section scrolled into view, else the document.
async function copyLink() {
  const target = currentLinkTarget();
  if (!(await copyText(viewerLink(target.hash)))) return;
  if (target.label) flash(`Link to ${target.label} copied`);
  copyLinkBtn.classList.add('copied');
  copyLinkBtn.setAttribute('aria-label', 'Link copied');
  clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copyLinkBtn.classList.remove('copied');
    copyLinkBtn.removeAttribute('aria-label');
  }, 1800);
}

function viewerLink(hash) {
  const url = new URL(`v/${encodePath(filePath)}`, document.baseURI);
  if (hash) url.hash = hash;
  return url.toString();
}

function frameDocument() {
  if (!state.meta || isImageDoc() || isPdfDoc() || isVideoDoc()) return null;
  const doc = frame.contentDocument;
  return doc && doc.body ? doc : null;
}

function currentLinkTarget() {
  const doc = frameDocument();
  const sel = doc && doc.getSelection();
  if (sel && !sel.isCollapsed && sel.toString().trim()) {
    const anchor = serializeRange(sel.getRangeAt(0), doc.body);
    if (anchor) return { hash: DocAnchors.quoteFragment(anchor), label: 'selection' };
  }
  if (state.activeCommentId) return { hash: DocAnchors.commentFragment(state.activeCommentId), label: 'comment' };
  const heading = doc && headingInView(doc);
  if (heading) return { hash: DocAnchors.idFragment(heading.id), label: `“${truncate(heading.textContent.trim(), 60)}”` };
  return { hash: '', label: '' };
}

// The section being read: the last heading above the top quarter of the
// frame. Nothing while the document is scrolled to the very top.
function headingInView(doc) {
  const win = doc.defaultView;
  if (!win || win.scrollY < 1) return null;
  let current = null;
  for (const heading of documentHeadings(doc)) {
    if (!heading.id) continue;
    const rect = heading.getBoundingClientRect();
    if (!rect.height) continue;
    if (rect.top > win.innerHeight / 4) break;
    current = heading;
  }
  return current;
}

function documentHeadings(doc) {
  return Array.from(doc.querySelectorAll('h1, h2, h3, h4, h5, h6'));
}

// Where the reader is in the framed document, so a reload (an edit on disk or
// a save from the editor) puts them back in the same section instead of at
// the top. The section heading is found again by id; if it was renamed, by
// its position when the outline kept its length, else by its closest text.
// Edits above it then don't shift what's on screen.
let pendingFrameScroll = null;

function captureFrameScroll() {
  const doc = frameDocument();
  if (!doc) return null;
  const headings = documentHeadings(doc);
  const heading = headingInView(doc);
  return {
    scrollY: doc.defaultView.scrollY,
    heading: heading && {
      id: heading.id,
      index: headings.indexOf(heading),
      count: headings.length,
      top: heading.getBoundingClientRect().top,
    },
  };
}

function restoreFrameScroll(saved) {
  const doc = frameDocument();
  if (!doc || !saved) return;
  const win = doc.defaultView;
  if (saved.heading) {
    const headings = documentHeadings(doc);
    let heading = headings.find((h) => h.id === saved.heading.id);
    if (!heading && headings.length === saved.heading.count) heading = headings[saved.heading.index];
    if (!heading) {
      const match = DocAnchors.matchHeading(saved.heading.id, headings.map((h) => ({ id: h.id, text: h.textContent })));
      heading = match && headings[match.index];
    }
    if (heading) {
      win.scrollBy(0, heading.getBoundingClientRect().top - saved.heading.top);
      return;
    }
  }
  win.scrollTo(0, saved.scrollY);
}

// ----- Anchor links -----
// The viewer URL's fragment addresses a comment (#c=…), a text quote (#q=…),
// or an element/heading id inside the framed document (see doc-anchors.js).
let pendingLocationHash = Boolean(location.hash);
let lastAppliedHash = null;
// Rendered-text range a #q= link resolved to, painted with the CSS Custom
// Highlight API so the document's DOM (and comment offsets) stay untouched.
let linkTarget = null;
const LINK_HIGHLIGHT = 'hc-link-target';

window.addEventListener('hashchange', onLocationHashChange);
window.addEventListener('popstate', onLocationHashChange);

function onLocationHashChange() {
  if (location.hash === lastAppliedHash) return;
  applyLocationHash({ smooth: true });
}

function applyPendingLocationHash() {
  if (!pendingLocationHash) return;
  pendingLocationHash = false;
  applyLocationHash();
}

function navigateToFragment(hash) {
  const url = new URL(location.href);
  url.hash = hash;
  history.pushState(null, '', url.toString());
  applyLocationHash({ smooth: true });
}

function applyLocationHash(opts = {}) {
  lastAppliedHash = location.hash;
  // The browser may have scrolled the (overflow: hidden) viewer chrome to an
  // element whose id matches the fragment; the target lives in the frame.
  document.scrollingElement.scrollTop = 0;
  clearLinkTarget();
  const fragment = DocAnchors.parseFragment(location.hash);
  if (!fragment) return;
  if (fragment.type === 'comment') {
    goToComment(fragment.id);
    return;
  }
  const doc = frameDocument();
  if (!doc) return;
  if (fragment.type === 'quote') goToQuote(doc, fragment, opts);
  else goToId(doc, fragment.id, opts);
}

function goToComment(id) {
  const comment = state.comments.find((c) => c.id === id);
  if (!comment) {
    flash('The linked comment is not in this document — it may have been deleted');
    return;
  }
  if (comment.resolved && filterSelect.value === 'open') {
    filterSelect.value = 'all';
    renderSidebar();
  }
  setActiveComment(id, { scrollFrame: true, scrollSidebar: true });
}

function goToQuote(doc, fragment, opts) {
  const match = AnchorResolver.resolveAnchor(collectText(doc.body), DocAnchors.quoteAnchor(fragment));
  if (!match) {
    flash('The linked text is no longer in this document');
    return;
  }
  linkTarget = { startIdx: match.startIdx, length: match.length };
  const range = paintLinkTarget();
  const el = range && (range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer.parentElement : range.startContainer);
  if (el) el.scrollIntoView({ block: 'center', behavior: opts.smooth ? 'smooth' : 'auto' });
}

function goToId(doc, id, opts) {
  let el = doc.getElementById(id) || doc.getElementsByName(id)[0];
  if (!el) {
    const headings = documentHeadings(doc);
    const match = DocAnchors.matchHeading(id, headings.map((h) => ({ id: h.id, text: h.textContent })));
    if (match) {
      el = headings[match.index];
      if (!match.exact) flash(`Section “${id}” not found — showing the closest match`);
    }
  }
  if (!el) {
    // Not a section we know; the document may route on its own hash.
    doc.defaultView.location.hash = id;
    if (/^[\p{L}\p{N}_-]+$/u.test(id) && !doc.getElementById(id)) flash(`Section “${id}” not found`);
    return;
  }
  el.scrollIntoView({ block: 'start', behavior: opts.smooth ? 'smooth' : 'auto' });
  el.classList.remove('hc-link-flash');
  void el.offsetWidth; // restart the animation when linking to the same element twice
  el.classList.add('hc-link-flash');
}

// Whether the viewer should handle an in-document "#…" link itself rather
// than leaving it to the document (which may use the hash for routing).
function isViewerFragment(doc, hash) {
  const fragment = DocAnchors.parseFragment(hash);
  if (!fragment) return false;
  if (fragment.type !== 'id') return true;
  if (doc.getElementById(fragment.id) || doc.getElementsByName(fragment.id).length) return true;
  return !!DocAnchors.matchHeading(fragment.id, documentHeadings(doc).map((h) => ({ id: h.id, text: h.textContent })));
}

function rangeFromOffsets(root, startIdx, endIdx) {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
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

// Highlights split text nodes when they re-render, which collapses live
// ranges, so the link target is repainted from offsets after each render.
function paintLinkTarget() {
  const doc = frameDocument();
  if (!doc || !linkTarget) return null;
  const range = rangeFromOffsets(doc.body, linkTarget.startIdx, linkTarget.startIdx + linkTarget.length);
  if (!range) return null;
  const win = doc.defaultView;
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
  const win = frame.contentWindow;
  if (win && win.CSS && win.CSS.highlights) win.CSS.highlights.delete(LINK_HIGHLIGHT);
}

// Give headings without an id a GitHub-style slug (markdown documents arrive
// with them already), and a ¶ link that copies a link to the section. The
// link has no text node, so rendered-text offsets for comments are unchanged.
function decorateHeadings(doc) {
  const slugger = DocAnchors.createSlugger(Array.from(doc.querySelectorAll('[id]'), (el) => el.id));
  for (const heading of documentHeadings(doc)) {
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

async function copySectionLink(heading) {
  const hash = DocAnchors.idFragment(heading.id);
  const copied = copyText(viewerLink(hash));
  navigateToFragment(hash);
  if (await copied) flash(`Link to “${truncate(heading.textContent.trim(), 60)}” copied`);
}

async function copyCommentLink(commentId) {
  if (await copyText(viewerLink(DocAnchors.commentFragment(commentId)))) flash('Link to comment copied');
}

// ----- Sharing -----
const shareWrap = document.getElementById('share-wrap');
const shareBtn = document.getElementById('share-btn');
const sharePopover = document.getElementById('share-popover');
const shareEmails = document.getElementById('share-emails');
const shareSave = document.getElementById('share-save');
const shareOwnerHint = document.getElementById('share-owner-hint');
const shareOwnerOnly = document.getElementById('share-owner-only');
// Shared and private docs are already owner-only for file changes, so the
// box is offered only for Everyone.
const shareOwnerOnlyLabel = shareOwnerOnly.closest('label');
let sharePerms = null;

function initShare() {
  shareWrap.hidden = false;
  shareBtn.addEventListener('click', () => {
    if (!sharePopover.hidden) return closeSharePopover();
    openSharePopover();
  });
  for (const radio of sharePopover.querySelectorAll('input[name="share-vis"]')) {
    radio.addEventListener('change', () => {
      shareEmails.hidden = shareVisibility() !== 'shared';
      shareOwnerOnlyLabel.hidden = shareVisibility() !== 'everyone';
    });
  }
  shareSave.addEventListener('click', saveShare);
  document.addEventListener('click', (e) => {
    if (sharePopover.hidden) return;
    if (shareWrap.contains(e.target)) return;
    closeSharePopover();
  });
  refreshShareState();
}

async function refreshShareState() {
  try {
    const res = await fetch(`api/file/permissions${apiQS}`);
    if (!res.ok) return;
    sharePerms = await res.json();
  } catch {
    return;
  }
  const v = sharePerms.visibility;
  shareBtn.textContent = v === 'private' ? '🔒 Private' : v === 'shared' ? '👥 Shared' : 'Share';
  shareBtn.classList.toggle('restricted', v !== 'everyone');
}

function shareVisibility() {
  const checked = sharePopover.querySelector('input[name="share-vis"]:checked');
  return checked ? checked.value : 'everyone';
}

function openSharePopover() {
  const v = (sharePerms && sharePerms.visibility) || 'everyone';
  const radio = sharePopover.querySelector(`input[name="share-vis"][value="${v}"]`);
  if (radio) radio.checked = true;
  shareEmails.value = ((sharePerms && sharePerms.sharedWith) || []).join('\n');
  shareEmails.hidden = v !== 'shared';
  shareOwnerOnly.checked = !!sharePerms && sharePerms.mutations === 'owner';
  shareOwnerOnlyLabel.hidden = v !== 'everyone';
  // Docs claimed by someone else are read-only here; the server enforces
  // owner-only writes regardless.
  const owner = sharePerms && sharePerms.owner;
  const notOwner = !!owner && owner.toLowerCase() !== String(signedInUser || '').toLowerCase();
  for (const el of sharePopover.querySelectorAll('input, textarea, #share-save')) el.disabled = notOwner;
  shareOwnerHint.hidden = !notOwner;
  if (notOwner) shareOwnerHint.textContent = `Only the owner (${owner}) can change sharing.`;
  sharePopover.hidden = false;
  shareBtn.setAttribute('aria-expanded', 'true');
}

function closeSharePopover() {
  sharePopover.hidden = true;
  shareBtn.setAttribute('aria-expanded', 'false');
}

async function saveShare() {
  const visibility = shareVisibility();
  const body = { visibility };
  // Without the box, the server keeps the doc's current mode.
  if (visibility === 'everyone') body.mutations = shareOwnerOnly.checked ? 'owner' : 'everyone';
  if (visibility === 'shared') {
    body.sharedWith = shareEmails.value.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  }
  const res = await fetch(`api/file/permissions${apiQS}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    flash(err.error || 'Failed to update sharing');
    return;
  }
  sharePerms = await res.json();
  closeSharePopover();
  refreshShareState();
  // The mode decides which comment actions this viewer gets.
  state.meta.mutations = sharePerms.mutations;
  renderSidebar();
  flash('Sharing updated');
}

applyRecipientName();

function applyRecipientName() {
  const recipient = new URLSearchParams(location.search).get('for');
  if (!recipient) return;
  if (!authorInput.disabled && !localStorage.getItem('hc:author')) {
    authorInput.value = recipient;
    localStorage.setItem('hc:author', recipient);
  }
  const url = new URL(location.href);
  url.searchParams.delete('for');
  history.replaceState(null, '', url.toString());
}

function legacyCopy(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (e) {
    return false;
  }
}

filterSelect.addEventListener('change', async () => {
  if (filterSelect.value === 'deleted') await loadDeletedComments();
  renderSidebar();
});
const commentSortSelect = document.getElementById('comment-sort');
commentSortSelect.value = localStorage.getItem('hc:commentSort') || 'position';
if (!commentSortSelect.value) commentSortSelect.value = 'position';
commentSortSelect.addEventListener('change', () => {
  localStorage.setItem('hc:commentSort', commentSortSelect.value);
  renderSidebar();
});
sendToAgentBtn.addEventListener('click', dispatchToAgent);

bootstrap();

async function bootstrap() {
  if (!filePath) {
    document.body.innerHTML = '<p style="padding:2rem">Missing document path.</p>';
    return;
  }
  const res = await fetch(`api/file${apiQS}`);
  if (!res.ok) {
    document.body.innerHTML = '<p style="padding:2rem">File not found.</p>';
    return;
  }
  state.meta = await res.json();
  state.comments = state.meta.comments || [];
  lastCommentsEtag = JSON.stringify(state.comments);
  lastDocModifiedAt = state.meta.modifiedAt;
  exportRaw.href = `raw/${encodePath(state.meta.file)}?download=1`;
  exportRaw.download = state.meta.name;
  exportBtn.disabled = false;
  editDocumentBtn.hidden = !state.meta.editable;
  document.getElementById('page-title').textContent = state.meta.title;
  await renderBreadcrumb();
  renderSitePages();
  document.title = `${state.meta.title} — html-comments`;

  if (isImageDoc()) {
    setupImageMode();
  } else if (isPdfDoc()) {
    setupPdfMode();
  } else if (isVideoDoc()) {
    setupVideoMode();
  } else {
    frame.addEventListener('load', () => {
      // A reloaded document may have moved the linked text.
      linkTarget = null;
      injectFrameHooks();
      applyDarkPage();
      renderHighlights();
      renderSidebar();
      restoreFrameScroll(pendingFrameScroll);
      pendingFrameScroll = null;
      applyPendingLocationHash();
      scheduleAnchorReport();
    });
    frame.src = docUrl();
  }

  setInterval(pollComments, POLL_COMMENTS_MS);
  setInterval(pollDocument, POLL_DOC_MS);
  setInterval(pollAgentStatus, POLL_COMMENTS_MS);
  pollAgentStatus();
}

// Breadcrumb: each folder segment of the current file's path is clickable and
// opens a dropdown of that folder's contents, so you can jump to a sibling file
// (or drill into a subfolder) without returning to the home screen.
let treeCache = null;

async function getTree(force) {
  if (treeCache && !force) return treeCache;
  try {
    const res = await fetch('api/tree');
    if (!res.ok) return treeCache;
    treeCache = await res.json();
  } catch {}
  return treeCache;
}

function findDirNode(tree, relDir) {
  if (!tree) return null;
  if (!relDir) return tree;
  let node = tree;
  for (const seg of relDir.split('/')) {
    if (!node || !node.children) return null;
    node = node.children.find((c) => c.type === 'dir' && c.name === seg);
  }
  return node || null;
}

async function renderBreadcrumb() {
  const el = document.getElementById('page-path');
  if (!el) return;
  const tree = await getTree();
  el.innerHTML = '';
  const parts = state.meta.path.split('/');
  parts.pop();
  const fileName = state.meta.name;
  const rootName = (tree && tree.name) || 'root';

  el.appendChild(makeCrumb(rootName, ''));
  let dir = '';
  for (const seg of parts) {
    el.appendChild(makeSeparator());
    dir = dir ? `${dir}/${seg}` : seg;
    el.appendChild(makeCrumb(seg, dir));
  }
  el.appendChild(makeSeparator());
  const cur = document.createElement('span');
  cur.className = 'crumb crumb-current';
  cur.textContent = fileName;
  el.appendChild(cur);
}

// A site page lists the site's pages above its comments, with each page's
// open comment count, so a reviewer sees feedback across the whole site.
function renderSitePages() {
  const nav = document.getElementById('site-pages');
  const dir = state.meta.site && findDirNode(treeCache, state.meta.site);
  const pages = [];
  const visit = (node) => {
    for (const c of node.children || []) c.type === 'dir' ? visit(c) : pages.push(c);
  };
  if (dir) visit(dir);
  nav.hidden = pages.length < 2;
  if (nav.hidden) return;
  nav.innerHTML = '';
  const title = document.createElement('div');
  title.className = 'site-pages-title muted';
  title.textContent = `🌐 Site ${state.meta.site.split('/').pop()}`;
  nav.appendChild(title);
  for (const page of pages) {
    const a = document.createElement('a');
    a.className = 'site-page' + (page.path === state.meta.path ? ' current' : '');
    a.href = `v/${encodePath(page.path)}`;
    a.textContent = page.file.slice(state.meta.site.length + 1);
    if (page.path === state.meta.path) a.setAttribute('aria-current', 'page');
    if (page.openCount) {
      const count = document.createElement('span');
      count.className = 'site-page-count';
      count.textContent = page.openCount;
      count.title = `${page.openCount} open`;
      a.appendChild(count);
    }
    nav.appendChild(a);
  }
}

function makeSeparator() {
  const sep = document.createElement('span');
  sep.className = 'crumb-sep';
  sep.textContent = '/';
  sep.setAttribute('aria-hidden', 'true');
  return sep;
}

function makeCrumb(label, dir) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'crumb crumb-dir';
  btn.textContent = label;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFolderMenu(btn, dir);
  });
  return btn;
}

let openMenu = null;

function closeFolderMenu() {
  if (openMenu) {
    openMenu.remove();
    openMenu = null;
  }
  document.removeEventListener('click', onDocClickForMenu, true);
  document.removeEventListener('keydown', onKeydownForMenu, true);
}

function onDocClickForMenu(e) {
  if (openMenu && !openMenu.contains(e.target)) closeFolderMenu();
}

function onKeydownForMenu(e) {
  if (e.key === 'Escape') closeFolderMenu();
}

async function toggleFolderMenu(btn, dir) {
  // Clicking the same crumb again closes the menu.
  if (openMenu && openMenu._anchor === btn) {
    closeFolderMenu();
    return;
  }
  closeFolderMenu();
  const tree = await getTree(true);
  const node = findDirNode(tree, dir);
  if (!node) return;
  const menu = document.createElement('div');
  menu.className = 'folder-menu';
  menu._anchor = btn;
  document.body.appendChild(menu);
  openMenu = menu;
  buildFolderMenu(menu, node, []);
  setTimeout(() => {
    document.addEventListener('click', onDocClickForMenu, true);
    document.addEventListener('keydown', onKeydownForMenu, true);
  }, 0);
}

function buildFolderMenu(menu, node, stack) {
  menu.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'folder-menu-head';
  if (stack.length) {
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'folder-menu-back';
    back.textContent = '‹';
    back.title = 'Back';
    back.addEventListener('click', (e) => {
      e.stopPropagation();
      buildFolderMenu(menu, stack[stack.length - 1], stack.slice(0, -1));
    });
    head.appendChild(back);
  }
  // The title opens this folder's index (the file browser's folder view).
  const title = document.createElement('a');
  title.className = 'folder-menu-title';
  title.href = node.path ? `./?folder=${encodeURIComponent(node.path)}` : './';
  title.title = 'Open folder index';
  title.textContent = node.name || 'root';
  head.appendChild(title);
  menu.appendChild(head);

  const list = document.createElement('div');
  list.className = 'folder-menu-list';
  const children = node.children || [];
  if (!children.length) {
    const empty = document.createElement('div');
    empty.className = 'folder-menu-empty muted';
    empty.textContent = 'No files in this folder.';
    list.appendChild(empty);
  }
  for (const child of children) {
    if (child.type === 'dir') {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'folder-menu-item';
      row.innerHTML = `<span class="mi-icon">📁</span><span class="mi-name">${escapeHtml(child.name)}</span><span class="mi-chev">›</span>`;
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        buildFolderMenu(menu, child, [...stack, node]);
      });
      list.appendChild(row);
    } else {
      list.appendChild(makeMenuFile(child));
    }
  }
  menu.appendChild(list);
  if (openMenu === menu) positionMenu(menu, menu._anchor);
}

function makeMenuFile(node) {
  const a = document.createElement('a');
  a.className = 'folder-menu-item' + (node.path === state.meta.path ? ' current' : '');
  a.href = `v/${encodePath(node.path)}`;
  const icon = { html: '📄', markdown: '📝', json: '🔢', pdf: '📕', image: '🖼️', video: '🎬' }[node.kind] || '📄';
  const badge = node.openCount > 0
    ? `<span class="badge badge-open" title="${node.openCount} open / ${node.commentCount} total">${node.openCount}</span>`
    : node.commentCount > 0
      ? `<span class="badge badge-resolved" title="${node.commentCount} comment(s), all resolved">${node.commentCount}</span>`
      : '';
  a.innerHTML = `<span class="mi-icon">${icon}</span><span class="mi-name">${escapeHtml(node.name)}</span>${badge}`;
  return a;
}

function positionMenu(menu, anchorBtn) {
  const r = anchorBtn.getBoundingClientRect();
  menu.style.top = `${r.bottom + 4}px`;
  const maxLeft = window.innerWidth - menu.offsetWidth - 8;
  menu.style.left = `${Math.max(8, Math.min(r.left, maxLeft))}px`;
}

function isImageDoc() {
  return state.meta && state.meta.kind === 'image';
}

function isPdfDoc() {
  return state.meta && state.meta.kind === 'pdf';
}

function isVideoDoc() {
  return state.meta && state.meta.kind === 'video';
}

// /raw/ and /render/ address the real file (meta.file, extension and all),
// not the extension-free doc path.
function docUrl() {
  const encoded = encodePath(state.meta.file);
  return ['markdown', 'json'].includes(state.meta.kind) ? `render/${encoded}` : `raw/${encoded}`;
}

async function pollComments() {
  if (commentsList.querySelector('.composer-host, .reply-composer')) return;
  try {
    const res = await fetch(`api/file/comments${apiQS}`);
    if (!res.ok) return;
    const data = await res.json();
    const etag = JSON.stringify(data.comments);
    if (etag === lastCommentsEtag) return;
    lastCommentsEtag = etag;
    if (mergeComments(data.comments)) {
      renderHighlights();
      renderSidebar();
    }
  } catch {}
}

// One fixed button for owners and reviewers alike: it queues the comments
// not yet sent as one batch, and the `queued` event tells a router the batch
// is ready. Instructions for pasting into an agent are in the Export menu.
async function dispatchToAgent() {
  if (!state.meta) return;
  const count = unsentCount();
  sendToAgentBtn.disabled = true;
  let queued = false;
  let error = 'Failed to queue';
  try {
    const res = await fetch(`api/agent/queue${apiQS}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authorHeaders() },
      body: JSON.stringify({ source: 'viewer' }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) queued = true;
    else error = data.error || error;
  } catch {}
  if (queued) {
    agentDispatch.queued = Math.max(agentDispatch.queued, 1);
    for (const comment of state.comments) if (!comment.resolved) agentDispatch.sentIds.add(comment.id);
    flash(`Sent ${count} ${count === 1 ? 'comment' : 'comments'}`);
  }
  agentDispatch.note = queued ? '' : error;
  updateAgentDispatch();
  pollAgentStatus();
}

function agentInstructions() {
  const server = new URL('.', document.baseURI).toString().replace(/\/$/, '');
  const quotedServer = shellQuote(server);
  const quotedPath = shellQuote(state.meta.path);
  const quotedFile = shellQuote(state.meta.file);
  return `Handle feedback for ${state.meta.path} with the html-comments CLI:

export HTML_COMMENTS_URL=${quotedServer}
# Set HTML_COMMENTS_TOKEN too if the server requires it.

# Claim the review lease and read its comments. Save review.id and review.lease.id.
html-comments poll --path ${quotedPath} --lease 300

# Apply each comment, then reply and resolve it.
html-comments reply ${quotedPath} <comment-id> "What changed" --resolve

# If needed, publish the updated artifact.
html-comments publish <local-file> --to ${quotedFile}

# After every comment is complete, acknowledge the lease.
html-comments ack <review.id> <review.lease.id>

Do not ack incomplete work. If the lease expires, poll again before acking.`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return legacyCopy(text);
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

// Open comments that no queued or leased batch holds. Counted locally so a
// new comment shows up at once, with the sent set refreshed by each poll.
function unsentCount() {
  return state.comments.filter((comment) => !comment.resolved && !agentDispatch.sentIds.has(comment.id)).length;
}

function updateAgentDispatch() {
  const open = state.comments.filter((comment) => !comment.resolved).length;
  const unsent = unsentCount();
  const { waiting, queued, note } = agentDispatch;
  sendToAgentBtn.disabled = unsent === 0;
  sendToAgentBtn.textContent = unsent ? `Send ${unsent} ${unsent === 1 ? 'comment' : 'comments'}` : 'Send comments';
  if (note) agentStatus.textContent = note;
  else if (!open) agentStatus.textContent = 'No open comments';
  else if (queued) agentStatus.textContent = unsent ? 'Earlier comments sent' : 'Sent · waiting for the agent';
  else if (!unsent) agentStatus.textContent = 'All comments sent';
  else agentStatus.textContent = waiting ? 'Agent waiting' : '';
}

async function pollAgentStatus() {
  try {
    const res = await fetch(`api/agent/status${apiQS}`);
    if (!res.ok) return;
    const status = await res.json();
    agentDispatch.waiting = Boolean(status.agentWaiting);
    agentDispatch.queued = status.queued || 0;
    agentDispatch.sentIds = new Set(status.sentCommentIds || []);
    updateAgentDispatch();
  } catch {}
}

function mergeComments(serverComments) {
  const localById = new Map(state.comments.map((c) => [c.id, c]));
  const serverById = new Map(serverComments.map((c) => [c.id, c]));
  let changed = false;
  for (const sc of serverComments) {
    if (!localById.has(sc.id)) {
      state.comments.push(sc);
      changed = true;
    } else {
      const lc = localById.get(sc.id);
      if (JSON.stringify(lc) !== JSON.stringify(sc)) {
        Object.assign(lc, sc);
        changed = true;
      }
    }
  }
  const prevLen = state.comments.length;
  state.comments = state.comments.filter((c) => serverById.has(c.id));
  if (state.comments.length !== prevLen) changed = true;
  return changed;
}

async function pollDocument() {
  if (!editorStage.hidden) return;
  if (commentsList.querySelector('.composer-host, .reply-composer')) return;
  try {
    const res = await fetch(`api/file${apiQS}`);
    if (!res.ok) return;
    const meta = await res.json();
    if (meta.modifiedAt === lastDocModifiedAt) return;
    lastDocModifiedAt = meta.modifiedAt;
    state.meta = meta;
    flash('Document updated — reloading…');
    if (isImageDoc()) {
      pageImage.src = `${docUrl()}?_t=${Date.now()}`;
    } else if (isPdfDoc()) {
      setupPdfMode(`${docUrl()}?_t=${Date.now()}`, pdfStage.scrollTop);
    } else if (isVideoDoc()) {
      pageVideo.src = `${docUrl()}?_t=${Date.now()}`;
    } else {
      pendingFrameScroll = captureFrameScroll();
      frame.src = `${docUrl()}?_t=${Date.now()}`;
    }
  } catch {}
}

async function openEditor() {
  if (!state.meta || !state.meta.editable || !editorStage.hidden) return;
  editDocumentBtn.disabled = true;
  try {
    const res = await fetch(`raw/${encodePath(state.meta.file)}?_t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error();
    editorOriginal = await res.text();
  } catch {
    flash('Failed to load document source');
    editDocumentBtn.disabled = false;
    return;
  }
  editorModifiedAt = state.meta.modifiedAt;
  editorFrameScroll = captureFrameScroll();
  editorSource.value = editorOriginal;
  editorTitle.textContent = `Edit ${state.meta.name}`;
  editorStatus.textContent = '';
  editorStatus.classList.remove('editor-error');
  popover.hidden = true;
  frame.hidden = true;
  editorStage.hidden = false;
  setSourceMode(false);
  loadRichEditor(editorOriginal, editorFrameScroll && editorFrameScroll.scrollY);
  editDocumentBtn.disabled = false;
}

function closeEditor(confirmDiscard) {
  if (editorStage.hidden) return;
  if (confirmDiscard && currentSource() !== editorOriginal && !window.confirm('Discard your unsaved changes?')) return;
  clearTimeout(statusTimer);
  hideLinkPopover();
  editorStage.hidden = true;
  frame.hidden = false;
  editorFrame.onload = null;
  editorFrame.srcdoc = '';
  richActive = null;
  editorStatus.textContent = '';
  editorStatus.classList.remove('editor-error');
}

function updateEditorStatus() {
  clearTimeout(statusTimer);
  editorStatus.classList.remove('editor-error');
  editorStatus.textContent = currentSource() === editorOriginal ? '' : 'Unsaved changes';
}

function rawDirectoryUrl() {
  const parts = state.meta.file.split('/');
  parts.pop();
  const dir = parts.length ? `${encodePath(parts.join('/'))}/` : '';
  return new URL(`raw/${dir}`, document.baseURI).toString();
}

function withPreviewBase(source) {
  const base = `<base href="${escapeHtml(rawDirectoryUrl())}">`;
  if (/<head\b[^>]*>/i.test(source)) return source.replace(/<head\b[^>]*>/i, (tag) => `${tag}${base}`);
  if (/<html\b[^>]*>/i.test(source)) return source.replace(/<html\b[^>]*>/i, (tag) => `${tag}<head>${base}</head>`);
  return `${base}${source}`;
}

function markdownEditorDocument(source) {
  return `<!doctype html><html><head><meta charset="utf-8"><base href="${escapeHtml(rawDirectoryUrl())}"><style>
    body { max-width: 840px; margin: 0 auto; padding: 2.5rem 2rem 4rem; color: #1f2328; background: #fff; font: 16px/1.6 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
    h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.4em 0 0.5em; }
    h1 { font-size: 1.9em; } h2 { font-size: 1.45em; } h3 { font-size: 1.2em; }
    h1, h2 { border-bottom: 1px solid #d8dee4; padding-bottom: 0.3em; }
    p, ul, ol, blockquote, pre, table { margin: 0 0 1em; }
    a { color: #0969da; } img { max-width: 100%; }
    code { background: rgba(175,184,193,.2); padding: .1em .35em; border-radius: 4px; font: .88em ui-monospace, monospace; }
    pre { overflow-x: auto; padding: .8em 1em; border-radius: 8px; background: #f6f8fa; }
    pre code { padding: 0; background: none; } blockquote { border-left: 4px solid #d8dee4; padding-left: 1em; color: #59636e; }
    table { border-collapse: collapse; } th, td { border: 1px solid #d8dee4; padding: .35em .8em; text-align: left; }
  </style></head><body>${renderMarkdown(source, { breaks: false, headingIds: true, sourceMap: true })}</body></html>`;
}

// ---- Visual editor ----

const BLOCK_TYPES = [['p', 'Paragraph'], ['h1', 'Heading 1'], ['h2', 'Heading 2'], ['h3', 'Heading 3'], ['blockquote', 'Quote']];
const BLOCK_LABELS = { li: 'List item', td: 'Table cell', th: 'Table header', h4: 'Heading 4', h5: 'Heading 5', h6: 'Heading 6', dt: 'Term', dd: 'Definition', caption: 'Caption', figcaption: 'Caption' };
const NO_SPLIT = new Set(['td', 'th', 'caption', 'figcaption']);
const RICH_STYLE = `
  [data-hc-id], [data-hc-from] { outline: 1px solid transparent; outline-offset: 3px; border-radius: 3px; cursor: text; }
  [data-hc-id]:hover, [data-hc-from]:hover { outline-color: rgba(37, 99, 235, 0.35); }
  [data-hc-id]:focus, [data-hc-from]:focus, .hc-edit-active, .hc-edit-active:hover { outline: 2px solid #2563eb; }
`;

function editorDocument() {
  return editorFrame.contentDocument;
}

function loadRichEditor(source, scrollY) {
  richBase = source;
  richDirty = new Set();
  richActive = null;
  richRange = null;
  hideLinkPopover();
  updateFormatBar();
  editorFrame.onload = () => setupRichEditor(scrollY);
  if (state.meta.kind === 'markdown') {
    richRanges = [];
    editorFrame.srcdoc = markdownEditorDocument(source);
  } else {
    richRanges = RichEdit.htmlBlocks(source);
    editorFrame.srcdoc = withPreviewBase(RichEdit.annotateHtml(source, richRanges));
  }
}

function setupRichEditor(scrollY) {
  const doc = editorDocument();
  if (!doc || !doc.body) return;
  if (state.meta.kind === 'markdown') {
    doc.querySelectorAll('[data-src-lines]').forEach((el) => {
      const [start, end] = el.dataset.srcLines.split('-').map(Number);
      el.dataset.hcId = richRanges.push({ start, end }) - 1;
      el.removeAttribute('data-src-lines');
    });
  }
  const style = doc.createElement('style');
  style.textContent = RICH_STYLE;
  (doc.head || doc.body).appendChild(style);
  doc.querySelectorAll('[data-hc-id]').forEach((el) => { el.contentEditable = 'true'; });
  doc.execCommand('styleWithCSS', false, false);
  // Links never navigate the editor; the link popover opens them instead.
  doc.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('a[href]')) e.preventDefault();
  }, true);
  doc.addEventListener('focusin', (e) => setActiveBlock(blockOf(e.target)));
  doc.addEventListener('input', (e) => {
    const block = blockOf(e.target);
    if (block) markDirty(block);
  });
  doc.addEventListener('keydown', onEditorKeydown);
  doc.addEventListener('paste', onEditorPaste);
  doc.addEventListener('selectionchange', onEditorSelection);
  doc.defaultView.addEventListener('scroll', positionLinkPopover);
  if (scrollY) doc.defaultView.scrollTo(0, scrollY);
}

function blockOf(node) {
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  return el && el.closest ? el.closest('[data-hc-id], [data-hc-from]') : null;
}

function blockId(el) {
  return el.dataset.hcId != null ? el.dataset.hcId : el.dataset.hcFrom;
}

function markDirty(block) {
  richDirty.add(blockId(block));
  clearTimeout(statusTimer);
  statusTimer = setTimeout(updateEditorStatus, 150);
}

// The source as it stands: the source text in source mode, otherwise the
// loaded source with each changed block written back over its own range.
function currentSource() {
  if (sourceMode) return editorSource.value;
  const doc = editorDocument();
  if (!doc || !richDirty.size) return richBase;
  const markdown = state.meta.kind === 'markdown';
  const edits = [...richDirty].map((id) => ({
    range: richRanges[id],
    blocks: Array.from(doc.querySelectorAll(`[data-hc-id="${id}"], [data-hc-from="${id}"]`), (el) => ({
      tag: el.tagName.toLowerCase(),
      content: markdown ? RichEdit.blockMarkdown(el) : RichEdit.blockHtml(el),
    })),
  }));
  return markdown ? RichEdit.applyMarkdownEdits(richBase, edits) : RichEdit.applyHtmlEdits(richBase, edits);
}

function setSourceMode(on) {
  sourceMode = on;
  editorModeBtn.setAttribute('aria-pressed', String(on));
  editorSource.hidden = !on;
  editorFrame.hidden = on;
  formatBar.hidden = on;
  hideLinkPopover();
}

function toggleSourceMode() {
  if (!sourceMode) {
    editorSource.value = currentSource();
    setSourceMode(true);
    editorSource.focus();
  } else {
    setSourceMode(false);
    loadRichEditor(editorSource.value);
  }
  updateEditorStatus();
}

function setActiveBlock(el) {
  if (richActive && richActive !== el) richActive.classList.remove('hc-edit-active');
  richActive = el || null;
  if (el) el.classList.add('hc-edit-active');
  updateFormatBar();
}

function updateFormatBar() {
  const tag = richActive && richActive.tagName.toLowerCase();
  let types = [['', 'Block type']];
  if (tag) types = BLOCK_TYPES.some(([t]) => t === tag) ? BLOCK_TYPES : [[tag, BLOCK_LABELS[tag] || tag]];
  // Built with DOM nodes: the tag name comes from the edited document, so it
  // must never be parsed as markup.
  formatBlock.replaceChildren(...types.map(([v, label]) => new Option(label, v)));
  formatBlock.value = tag || '';
  formatBlock.disabled = types.length < 2;
  formatBar.querySelectorAll('button').forEach((b) => { b.disabled = !richActive; });
  formatHint.textContent = richActive ? 'Select text to format' : 'Click a heading, paragraph, or list item to edit it';
}

function retypeBlock(tag) {
  const el = richActive;
  // Only retype to the block types the dropdown offers; take the tag name from
  // that list, not from the select's value.
  const type = BLOCK_TYPES.find(([t]) => t === tag);
  if (!el || !type || el.tagName.toLowerCase() === type[0]) return;
  const next = el.ownerDocument.createElement(type[0]);
  for (const attr of el.attributes) next.setAttribute(attr.name, attr.value);
  next.append(...el.childNodes);
  el.replaceWith(next);
  markDirty(next);
  next.focus();
  placeCaret(next, Infinity);
}

function textNodes(el) {
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  return nodes;
}

function placeCaret(el, offset) {
  const doc = el.ownerDocument;
  const r = doc.createRange();
  r.selectNodeContents(el);
  r.collapse(true);
  for (const node of textNodes(el)) {
    if (offset <= node.nodeValue.length) {
      r.setStart(node, offset);
      r.collapse(true);
      break;
    }
    offset -= node.nodeValue.length;
    r.setStart(node, node.nodeValue.length);
    r.collapse(true);
  }
  const sel = doc.getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}

function caretOffset(block, sel) {
  const r = sel.getRangeAt(0);
  const pre = block.ownerDocument.createRange();
  pre.selectNodeContents(block);
  pre.setEnd(r.startContainer, r.startOffset);
  return pre.toString().length;
}

function neighborBlock(block, dir) {
  const all = Array.from(block.ownerDocument.querySelectorAll('[data-hc-id], [data-hc-from]'));
  return all[all.indexOf(block) + dir] || null;
}

function onEditorKeydown(e) {
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.toLowerCase();
  if (mod && key === 's') {
    e.preventDefault();
    saveDocument();
    return;
  }
  if (e.key === 'Escape') hideLinkPopover();
  const block = blockOf(e.target);
  if (!block) return;
  if (mod && key === 'k') {
    e.preventDefault();
    applyFormat('link');
    return;
  }
  if (e.key === 'Enter') {
    // Blocks map to source ranges, so Enter makes a new block instead of a line break.
    e.preventDefault();
    if (!e.shiftKey && !NO_SPLIT.has(block.tagName.toLowerCase())) splitBlock(block);
    return;
  }
  const sel = block.ownerDocument.getSelection();
  if (!sel.rangeCount || !sel.isCollapsed) return;
  const offset = caretOffset(block, sel);
  if (e.key === 'Backspace' && offset === 0) {
    const prev = neighborBlock(block, -1);
    if (prev && !NO_SPLIT.has(block.tagName.toLowerCase()) && !NO_SPLIT.has(prev.tagName.toLowerCase())) {
      e.preventDefault();
      joinBlocks(prev, block);
    }
  } else if (e.key === 'ArrowUp' && offset === 0) {
    const prev = neighborBlock(block, -1);
    if (prev) {
      e.preventDefault();
      prev.focus();
      placeCaret(prev, Infinity);
    }
  } else if (e.key === 'ArrowDown' && offset === block.textContent.length) {
    const next = neighborBlock(block, 1);
    if (next) {
      e.preventDefault();
      next.focus();
      placeCaret(next, 0);
    }
  }
}

function splitBlock(block) {
  const doc = block.ownerDocument;
  const sel = doc.getSelection();
  if (!sel.rangeCount) return;
  const r = sel.getRangeAt(0);
  r.deleteContents();
  const tail = doc.createRange();
  tail.selectNodeContents(block);
  tail.setStart(r.startContainer, r.startOffset);
  const rest = tail.extractContents();
  const tag = block.tagName.toLowerCase();
  const next = doc.createElement(/^h[1-6]$/.test(tag) ? 'p' : tag);
  next.dataset.hcFrom = blockId(block);
  next.contentEditable = 'true';
  next.append(rest);
  // An empty block needs a <br> to keep its height and take the caret.
  if (!next.textContent) next.innerHTML = '<br>';
  if (!block.textContent) block.innerHTML = '<br>';
  block.after(next);
  markDirty(block);
  next.focus();
  placeCaret(next, 0);
}

function joinBlocks(prev, block) {
  const caret = prev.textContent.length;
  if (!prev.textContent) prev.textContent = '';
  const moved = Array.from(block.childNodes).filter((n) => !(n.nodeName === 'BR' && !block.textContent));
  prev.append(...moved);
  markDirty(prev);
  markDirty(block);
  block.remove();
  if (!prev.textContent) prev.innerHTML = '<br>';
  prev.focus();
  placeCaret(prev, caret);
}

function onEditorPaste(e) {
  const block = blockOf(e.target);
  if (!block) return;
  // Plain text only, so formatting copied from other apps never reaches the file.
  e.preventDefault();
  const text = e.clipboardData.getData('text/plain').replace(/\s*\n\s*/g, ' ');
  const doc = block.ownerDocument;
  const sel = doc.getSelection();
  if (!sel.isCollapsed && /^(https?:\/\/|mailto:)\S+$/.test(text.trim())) {
    // A URL pasted over selected text links it.
    const a = wrapLink(doc, text.trim());
    if (a) showLinkPopover(a, false);
  } else {
    doc.execCommand('insertText', false, text);
  }
  markDirty(block);
}

function linkAt(node) {
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  const a = el && el.closest ? el.closest('a') : null;
  return a && blockOf(a) ? a : null;
}

function onEditorSelection() {
  const doc = editorDocument();
  const sel = doc && doc.getSelection();
  if (!sel || !sel.rangeCount || !blockOf(sel.anchorNode)) return;
  richRange = sel.getRangeAt(0).cloneRange();
  const a = linkAt(sel.anchorNode);
  if (richLink && richLink.editing) {
    if (a === richLink.a) return;
    linkAction('cancel');
  }
  if (a !== (richLink && richLink.a)) {
    if (a) showLinkPopover(a, false);
    else hideLinkPopover();
  }
}

function applyFormat(cmd) {
  const doc = editorDocument();
  const block = richActive;
  if (!doc || !block || !block.isConnected) return;
  const sel = doc.getSelection();
  if (doc.activeElement !== block) {
    block.focus();
    if (richRange && block.contains(richRange.startContainer)) {
      sel.removeAllRanges();
      sel.addRange(richRange);
    }
  }
  if (cmd === 'link') {
    const existing = sel.rangeCount && linkAt(sel.anchorNode);
    if (existing) return showLinkPopover(existing, true);
  }
  if (!sel.rangeCount || sel.isCollapsed || !block.contains(sel.anchorNode) || !block.contains(sel.focusNode)) {
    formatHint.textContent = 'Select some text first';
    return;
  }
  if (cmd === 'link') {
    const a = wrapLink(doc, '');
    if (a) showLinkPopover(a, true);
    return;
  }
  if (cmd === 'code') {
    const r = sel.getRangeAt(0);
    const code = doc.createElement('code');
    code.textContent = r.toString();
    r.deleteContents();
    r.insertNode(code);
  } else {
    doc.execCommand(cmd);
  }
  markDirty(block);
}

function wrapLink(doc, href) {
  doc.execCommand('createLink', false, '__hc_new_link__');
  const a = doc.querySelector('a[href="__hc_new_link__"]');
  if (a) a.setAttribute('href', href);
  return a;
}

function showLinkPopover(a, editing) {
  richLink = a ? { a, editing } : null;
  if (!a) {
    linkPopover.hidden = true;
    linkPopover.innerHTML = '';
    return;
  }
  const href = a.getAttribute('href') || '';
  linkPopover.innerHTML = editing
    ? `<input type="text" aria-label="Link address" placeholder="Paste a URL or a document path" value="${escapeHtml(href)}"><button type="button" data-link="apply">Apply</button>`
    : `<span class="link-popover-url" title="${escapeHtml(href)}">${escapeHtml(href)}</span><button type="button" data-link="open">Open</button><button type="button" data-link="edit">Edit</button><button type="button" data-link="remove" class="danger">Remove</button>`;
  linkPopover.hidden = false;
  positionLinkPopover();
  const input = linkPopover.querySelector('input');
  if (input) {
    input.focus();
    input.select();
  }
}

function hideLinkPopover() {
  showLinkPopover(null);
}

function positionLinkPopover() {
  if (!richLink) return;
  if (!richLink.a.isConnected) return hideLinkPopover();
  const stage = editorStage.getBoundingClientRect();
  const fr = editorFrame.getBoundingClientRect();
  const r = richLink.a.getBoundingClientRect();
  let top = fr.top - stage.top + r.bottom + 6;
  // Open above the link when there is no room below it.
  if (top + linkPopover.offsetHeight > stage.height) top = fr.top - stage.top + r.top - linkPopover.offsetHeight - 6;
  const left = Math.max(8, Math.min(fr.left - stage.left + r.left, stage.width - linkPopover.offsetWidth - 8));
  linkPopover.style.top = `${top}px`;
  linkPopover.style.left = `${left}px`;
}

function linkAction(act) {
  if (!richLink) return;
  const { a } = richLink;
  const block = blockOf(a);
  if (act === 'edit') return showLinkPopover(a, true);
  if (act === 'open') {
    const url = a.href; // resolved against the document's own folder
    const docPath = documentPathForLink(url, location.origin, appRoot, treeCache);
    const target = docPath ? new URL(`v/${encodePath(docPath)}${new URL(url).hash}`, document.baseURI).toString() : url;
    window.open(target, '_blank', 'noopener,noreferrer');
    return;
  }
  const unwrap = () => a.replaceWith(...a.childNodes);
  if (act === 'apply') {
    const input = linkPopover.querySelector('input');
    const href = input.value.trim();
    // Same scheme allowlist as markdown links: http(s), mailto, or relative.
    // Refuse anything else (javascript:, data:, …) instead of saving it.
    if (href && safeUrl(href) !== href) {
      input.setAttribute('aria-invalid', 'true');
      input.title = 'Use an http(s) or mailto link, or a document path';
      input.focus();
      return;
    }
    if (href) a.setAttribute('href', href);
    else unwrap();
  }
  if (act === 'cancel' && !a.getAttribute('href')) unwrap();
  if (act === 'remove') unwrap();
  hideLinkPopover();
  if (!block) return;
  markDirty(block);
  block.focus();
  if (a.isConnected) {
    // Put the caret right after the link, which keeps the popover closed.
    const r = block.ownerDocument.createRange();
    r.setStartAfter(a);
    r.collapse(true);
    const sel = block.ownerDocument.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }
}

async function saveDocument() {
  if (editorStage.hidden || editorSave.disabled) return;
  const source = currentSource();
  if (!source.length) {
    editorStatus.textContent = 'Document cannot be empty';
    editorStatus.classList.add('editor-error');
    return;
  }
  editorSave.disabled = true;
  editorCancel.disabled = true;
  editorStatus.textContent = 'Saving…';
  editorStatus.classList.remove('editor-error');
  try {
    const res = await fetch(`api/upload/${encodePath(state.meta.file)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Document-Modified-At': editorModifiedAt,
        'X-Upload-Source': 'editor',
        'X-Upload-Author': encodeURIComponent(authorInput.value || ''),
      },
      body: source,
    });
    const result = await res.json().catch(() => ({}));
    if (!res.ok) {
      editorStatus.textContent = res.status === 409
        ? 'A newer version exists. Copy your changes, then reload.'
        : (result.error || 'Save failed');
      editorStatus.classList.add('editor-error');
      return;
    }
    editorOriginal = source;
    editorModifiedAt = result.modifiedAt;
    const metaRes = await fetch(`api/file${apiQS}`);
    if (metaRes.ok) {
      state.meta = await metaRes.json();
      state.comments = state.meta.comments || [];
      lastCommentsEtag = JSON.stringify(state.comments);
      lastDocModifiedAt = state.meta.modifiedAt;
      document.getElementById('page-title').textContent = state.meta.title;
      document.title = `${state.meta.title} — html-comments`;
    } else {
      lastDocModifiedAt = result.modifiedAt;
    }
    closeEditor(false);
    pendingFrameScroll = editorFrameScroll;
    frame.src = `${docUrl()}?_t=${Date.now()}`;
    flash('Document saved');
  } catch {
    editorStatus.textContent = 'Save failed';
    editorStatus.classList.add('editor-error');
  } finally {
    editorSave.disabled = false;
    editorCancel.disabled = false;
  }
}

function injectFrameHooks() {
  const doc = frame.contentDocument;
  if (!doc) return;
  // Frame clicks do not bubble to the viewer's outside-click handler.
  doc.addEventListener('click', closeFolderMenu, true);
  const style = doc.createElement('style');
  style.textContent = `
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
  doc.head && doc.head.appendChild(style);
  decorateHeadings(doc);

  setupInlineImageComments(doc);
  doc.addEventListener('mouseup', onFrameSelection);
  doc.addEventListener('keyup', onFrameSelection);
  doc.addEventListener('click', (e) => {
    if (suppressInlineImageClick) {
      suppressInlineImageClick = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const link = e.target.closest && e.target.closest('a[href]');
    if (link) {
      const href = link.getAttribute('href');
      if (link.classList.contains('hc-heading-link')) {
        e.preventDefault();
        copySectionLink(link.parentElement);
        return;
      }
      // In-page "#…" links update the viewer URL so they can be shared and
      // navigated back from; fragments the viewer doesn't recognize are left
      // to the document, which may route on them.
      if (href && href.startsWith('#')) {
        if (isViewerFragment(doc, href)) {
          e.preventDefault();
          navigateToFragment(href);
        }
        return;
      }
      if (href) {
        e.preventDefault();
        const url = link.href; // resolved absolute URL
        const docPath = url && documentPathForLink(url, location.origin, appRoot, treeCache);
        const hash = url && new URL(url).hash;
        if (docPath === state.meta.path && hash && !(e.metaKey || e.ctrlKey)) {
          navigateToFragment(hash);
        } else if (docPath) {
          const viewerUrl = new URL(`v/${encodePath(docPath)}${hash || ''}`, document.baseURI).toString();
          if (e.metaKey || e.ctrlKey) window.open(viewerUrl, '_blank', 'noopener,noreferrer');
          else location.assign(viewerUrl);
        } else if (url) {
          window.open(url, '_blank', 'noopener,noreferrer');
        }
        return;
      }
    }
    const span = e.target.closest && e.target.closest('.hc-highlight, .hc-nearest');
    if (span) {
      const cid = span.dataset.commentId;
      setActiveComment(cid, { scrollSidebar: true });
    } else {
      setActiveComment(null);
      clearLinkTarget();
    }
  });
}

let suppressInlineImageClick = false;

function setupInlineImageComments(doc) {
  let drag = null;

  doc.addEventListener('dragstart', (e) => {
    if (e.target.closest && e.target.closest('img')) e.preventDefault();
  });
  doc.addEventListener('mousedown', (e) => {
    const image = e.target.closest && e.target.closest('img');
    if (e.button !== 0 || !image) return;
    const rect = image.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    popover.hidden = true;
    clearDraftRegion();
    drag = { image, x0: e.clientX - rect.left, y0: e.clientY - rect.top, rect };
  });
  doc.addEventListener('mousemove', (e) => {
    if (!drag) return;
    const box = dragBox(drag, e);
    if (!draftRegionEl) {
      e.preventDefault();
      draftRegionEl = doc.createElement('div');
      draftRegionEl.className = 'hc-image-region-draft';
      doc.body.appendChild(draftRegionEl);
    }
    positionInlineRegion(draftRegionEl, drag.image, box);
  });
  doc.addEventListener('mouseup', (e) => {
    if (!drag) return;
    const box = dragBox(drag, e);
    const { image, rect } = drag;
    drag = null;
    if (box.w * rect.width < 8 || box.h * rect.height < 8) {
      clearDraftRegion();
      return;
    }
    e.preventDefault();
    suppressInlineImageClick = true;
    setTimeout(() => { suppressInlineImageClick = false; }, 0);
    positionInlineRegion(draftRegionEl, image, box);
    const images = Array.from(doc.images);
    const imageSrc = image.getAttribute('src') || '';
    state.pendingAnchor = {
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
    };
    document.getElementById('start-comment').textContent = state.reattachCommentId ? '🔗 Re-attach comment' : '💬 Add comment';
    copySelectionLinkBtn.hidden = true;
    const paneRect = document.querySelector('.page-pane').getBoundingClientRect();
    const frameRect = frame.getBoundingClientRect();
    const imageRect = image.getBoundingClientRect();
    popover.style.left = `${frameRect.left - paneRect.left + imageRect.left + box.x * imageRect.width}px`;
    popover.style.top = `${frameRect.top - paneRect.top + imageRect.top + (box.y + box.h) * imageRect.height + 6}px`;
    popover.hidden = false;
    e.stopImmediatePropagation();
  });
  doc.addEventListener('scroll', positionInlineImageHighlights, true);
  frame.contentWindow.addEventListener('resize', positionInlineImageHighlights);
  doc.addEventListener('load', (e) => {
    if (e.target.tagName === 'IMG') renderHighlights();
  }, true);
}

// Image mode: the document is a single image shown directly in the pane (no
// iframe). Comments are anchored to rectangular regions drawn by dragging on
// the image, stored as fractions of the image size so they survive rescaling.
let draftRegionEl = null;

function setupImageMode() {
  frame.hidden = true;
  imageStage.hidden = false;
  const darkToggleLabel = darkPageToggle.closest('.toggle');
  if (darkToggleLabel) darkToggleLabel.hidden = true;
  pageImage.src = docUrl();
  pageImage.addEventListener('load', renderHighlights);
  pageImage.addEventListener('load', applyPendingLocationHash, { once: true });
  renderSidebar();

  let drag = null;
  imageOverlay.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.hc-region')) return;
    e.preventDefault();
    popover.hidden = true;
    clearDraftRegion();
    const rect = imageOverlay.getBoundingClientRect();
    drag = { x0: e.clientX - rect.left, y0: e.clientY - rect.top, rect };
    draftRegionEl = document.createElement('div');
    draftRegionEl.className = 'hc-region-draft';
    imageOverlay.appendChild(draftRegionEl);
  });
  window.addEventListener('mousemove', (e) => {
    if (!drag) return;
    positionRegion(draftRegionEl, dragBox(drag, e));
  });
  window.addEventListener('mouseup', (e) => {
    if (!drag) return;
    const box = dragBox(drag, e);
    const { rect } = drag;
    drag = null;
    // Treat tiny drags as a click: deselect instead of creating a sliver region.
    if (box.w * rect.width < 8 || box.h * rect.height < 8) {
      clearDraftRegion();
      setActiveComment(null);
      return;
    }
    positionRegion(draftRegionEl, box);
    state.pendingAnchor = {
      type: 'region',
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      imageWidth: pageImage.naturalWidth,
      imageHeight: pageImage.naturalHeight,
    };
    copySelectionLinkBtn.hidden = true;
    const paneRect = document.querySelector('.page-pane').getBoundingClientRect();
    const overlayRect = imageOverlay.getBoundingClientRect();
    popover.style.left = `${overlayRect.left - paneRect.left + box.x * overlayRect.width}px`;
    popover.style.top = `${overlayRect.top - paneRect.top + (box.y + box.h) * overlayRect.height + 6}px`;
    popover.hidden = false;
  });
}

// Video mode: the browser streams the file from /raw/ with range requests,
// fetching only its metadata until someone presses play. Comments cover the
// whole video, stored as a region spanning the full frame so agents and the
// API treat them like any other region comment.
function setupVideoMode() {
  frame.hidden = true;
  videoStage.hidden = false;
  const darkToggleLabel = darkPageToggle.closest('.toggle');
  if (darkToggleLabel) darkToggleLabel.hidden = true;
  pageVideo.addEventListener('loadedmetadata', applyPendingLocationHash, { once: true });
  pageVideo.src = docUrl();
  renderSidebar();
  const commentAtTime = document.getElementById('comment-at-time');
  const showTime = () => { commentAtTime.textContent = `⏱ Comment at ${formatVideoTime(pageVideo.currentTime)}`; };
  pageVideo.addEventListener('timeupdate', showTime);
  pageVideo.addEventListener('seeked', showTime);
  const startComment = (atTime) => {
    state.pendingAnchor = videoAnchor(atTime);
    openComposerForNewComment(state.pendingAnchor);
  };
  commentAtTime.addEventListener('click', () => startComment(true));
  document.getElementById('comment-on-video').addEventListener('click', () => startComment(false));
}

// The whole video, or (atTime) the moment it is paused at.
function videoAnchor(atTime) {
  const anchor = { type: 'region', x: 0, y: 0, w: 1, h: 1 };
  if (pageVideo.videoWidth) Object.assign(anchor, { imageWidth: pageVideo.videoWidth, imageHeight: pageVideo.videoHeight });
  if (atTime) {
    pageVideo.pause();
    anchor.time = Math.round(pageVideo.currentTime * 1000) / 1000;
  }
  return anchor;
}

// 75.4 → "1:15", 3725 → "1:02:05".
function formatVideoTime(seconds) {
  const s = Math.floor(seconds || 0);
  const mmss = `${Math.floor((s % 3600) / 60)}:${String(s % 60).padStart(2, '0')}`;
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mmss.padStart(5, '0')}` : mmss;
}

// PDF mode renders pages locally with PDF.js. Comments use page-specific
// rectangular regions, which remain stable as pages scale to fit the pane.
// Only pages near the viewport retain a rasterized canvas, keeping long PDFs
// from consuming memory for every page at once.
let pdfLoadGeneration = 0;
let pdfDocument = null;
let pdfPageObserver = null;
const pdfPageStates = new Map();

// scrollTop: where to put the reader back once enough pages are laid out,
// when reloading an updated PDF.
async function setupPdfMode(url = docUrl(), scrollTop = 0) {
  const generation = ++pdfLoadGeneration;
  if (pdfPageObserver) pdfPageObserver.disconnect();
  pdfPageObserver = null;
  for (const state of pdfPageStates.values()) state.renderTask?.cancel();
  pdfPageStates.clear();
  if (pdfDocument) pdfDocument.destroy();
  pdfDocument = null;
  frame.hidden = true;
  imageStage.hidden = true;
  pdfStage.hidden = false;
  pdfPages.innerHTML = '';
  clearDraftRegion();
  state.pendingAnchor = null;
  popover.hidden = true;
  pdfLoading.className = 'pdf-loading';
  pdfLoading.textContent = 'Loading PDF…';
  pdfLoading.hidden = false;
  const darkToggleLabel = darkPageToggle.closest('.toggle');
  if (darkToggleLabel) darkToggleLabel.hidden = true;
  renderSidebar();

  try {
    const pdfjs = await import('./vendor/pdfjs/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('vendor/pdfjs/pdf.worker.min.mjs', document.baseURI).toString();
    const pdf = await pdfjs.getDocument({
      url: new URL(url, document.baseURI).toString(),
      // Image and colour decoders (JPEG 2000, JBIG2, ICC) the worker loads on demand.
      wasmUrl: new URL('vendor/pdfjs/wasm/', document.baseURI).toString(),
    }).promise;
    if (generation !== pdfLoadGeneration) {
      pdf.destroy();
      return;
    }
    pdfDocument = pdf;
    pdfPageObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const pageState = pdfPageStates.get(entry.target);
        if (!pageState) continue;
        pageState.visible = entry.isIntersecting;
        if (entry.isIntersecting) renderPdfPage(pageState, generation);
        else releasePdfPage(pageState);
      }
    }, { root: pdfStage, rootMargin: '100% 0px' });

    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      if (generation !== pdfLoadGeneration) {
        pdf.destroy();
        return;
      }
      const viewport = page.getViewport({ scale: 1.5 });
      const pageEl = document.createElement('div');
      pageEl.className = 'pdf-page';
      pageEl.dataset.pageNumber = String(pageNumber);
      pageEl.style.width = `${viewport.width}px`;
      pageEl.style.aspectRatio = `${viewport.width} / ${viewport.height}`;

      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      pageEl.appendChild(canvas);

      const overlay = document.createElement('div');
      overlay.className = 'pdf-overlay';
      overlay.dataset.pageNumber = String(pageNumber);
      overlay.dataset.pageWidth = String(viewport.width / 1.5);
      overlay.dataset.pageHeight = String(viewport.height / 1.5);
      pageEl.appendChild(overlay);

      const label = document.createElement('span');
      label.className = 'pdf-page-number';
      label.textContent = `${pageNumber} / ${pdf.numPages}`;
      pageEl.appendChild(label);
      pdfPages.appendChild(pageEl);
      wirePdfOverlay(overlay);
      pdfPageStates.set(pageEl, { page, pageEl, canvas, viewport, renderTask: null, rendered: false, visible: false });
      pdfPageObserver.observe(pageEl);
      if (scrollTop && pdfStage.scrollHeight >= scrollTop + pdfStage.clientHeight) {
        pdfStage.scrollTop = scrollTop;
        scrollTop = 0;
      }
    }
    if (scrollTop) pdfStage.scrollTop = scrollTop;
    pdfLoading.hidden = true;
    renderHighlights();
    applyPendingLocationHash();
  } catch (error) {
    if (generation !== pdfLoadGeneration) return;
    pdfLoading.classList.add('pdf-error');
    pdfLoading.textContent = 'This PDF could not be displayed.';
    console.error('PDF rendering failed', error);
  }
}

async function renderPdfPage(pageState, generation) {
  if (generation !== pdfLoadGeneration || pageState.rendered || pageState.renderTask || pageState.failed) return;
  const { page, pageEl, canvas, viewport } = pageState;
  const pixelRatio = window.devicePixelRatio || 1;
  canvas.width = Math.floor(viewport.width * pixelRatio);
  canvas.height = Math.floor(viewport.height * pixelRatio);
  const renderTask = page.render({
    canvasContext: canvas.getContext('2d'),
    viewport,
    transform: pixelRatio === 1 ? null : [pixelRatio, 0, 0, pixelRatio, 0, 0],
  });
  pageState.renderTask = renderTask;
  try {
    await renderTask.promise;
    pageState.rendered = true;
    pageEl.classList.add('pdf-page-rendered');
  } catch (error) {
    if (error?.name !== 'RenderingCancelledException' && generation === pdfLoadGeneration) {
      pageState.failed = true;
      pageEl.classList.add('pdf-page-error');
      console.error('PDF page rendering failed', error);
    }
  } finally {
    pageState.renderTask = null;
    if (!pageState.visible) {
      page.cleanup();
    } else if (!pageState.rendered && !pageState.failed) {
      renderPdfPage(pageState, generation);
    }
  }
}

function releasePdfPage(pageState) {
  pageState.renderTask?.cancel();
  pageState.rendered = false;
  pageState.pageEl.classList.remove('pdf-page-rendered');
  // Resetting the bitmap dimensions releases its backing memory while the
  // page element and comment overlay keep their stable size and position.
  pageState.canvas.width = 1;
  pageState.canvas.height = 1;
  if (!pageState.renderTask) pageState.page.cleanup();
}

function wirePdfOverlay(overlay) {
  let drag = null;
  overlay.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('.hc-region')) return;
    e.preventDefault();
    overlay.setPointerCapture(e.pointerId);
    popover.hidden = true;
    clearDraftRegion();
    const rect = overlay.getBoundingClientRect();
    drag = { x0: e.clientX - rect.left, y0: e.clientY - rect.top, rect };
    draftRegionEl = document.createElement('div');
    draftRegionEl.className = 'hc-region-draft';
    overlay.appendChild(draftRegionEl);
  });
  overlay.addEventListener('pointermove', (e) => {
    if (drag) positionRegion(draftRegionEl, dragBox(drag, e));
  });
  overlay.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const box = dragBox(drag, e);
    const { rect } = drag;
    drag = null;
    if (box.w * rect.width < 8 || box.h * rect.height < 8) {
      clearDraftRegion();
      setActiveComment(null);
      return;
    }
    positionRegion(draftRegionEl, box);
    state.pendingAnchor = {
      type: 'region',
      pageNumber: Number(overlay.dataset.pageNumber),
      pageWidth: Number(overlay.dataset.pageWidth),
      pageHeight: Number(overlay.dataset.pageHeight),
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
    };
    document.getElementById('start-comment').textContent = state.reattachCommentId ? '🔗 Re-attach comment' : '💬 Add comment';
    copySelectionLinkBtn.hidden = true;
    const paneRect = document.querySelector('.page-pane').getBoundingClientRect();
    const overlayRect = overlay.getBoundingClientRect();
    popover.style.left = `${overlayRect.left - paneRect.left + box.x * overlayRect.width}px`;
    popover.style.top = `${overlayRect.top - paneRect.top + (box.y + box.h) * overlayRect.height + 6}px`;
    popover.hidden = false;
  });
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

// Regions are positioned with percentages so they track the displayed image
// size with no resize listeners.
function positionRegion(el, box) {
  el.style.left = `${box.x * 100}%`;
  el.style.top = `${box.y * 100}%`;
  el.style.width = `${box.w * 100}%`;
  el.style.height = `${box.h * 100}%`;
}

function positionInlineRegion(el, image, box) {
  const rect = image.getBoundingClientRect();
  el.style.left = `${rect.left + box.x * rect.width}px`;
  el.style.top = `${rect.top + box.y * rect.height}px`;
  el.style.width = `${box.w * rect.width}px`;
  el.style.height = `${box.h * rect.height}px`;
}

function inlineImageForAnchor(doc, anchor) {
  const images = Array.from(doc.images);
  const indexed = images[anchor.imageIndex];
  if (indexed && indexed.getAttribute('src') === anchor.imageSrc) return indexed;
  const matching = images.filter((image) => image.getAttribute('src') === anchor.imageSrc);
  return matching[anchor.imageOccurrence || 0] || null;
}

function positionInlineImageHighlights() {
  const doc = frame.contentDocument;
  if (!doc) return;
  for (const el of doc.querySelectorAll('.hc-image-region')) {
    const comment = state.comments.find((candidate) => candidate.id === el.dataset.commentId);
    const image = comment && inlineImageForAnchor(doc, comment.anchor);
    if (image) positionInlineRegion(el, image, comment.anchor);
  }
}

function clearDraftRegion() {
  if (draftRegionEl) {
    draftRegionEl.remove();
    draftRegionEl = null;
  }
}

function renderImageHighlights() {
  imageOverlay.querySelectorAll('.hc-region').forEach((el) => el.remove());
  const hideResolved = hideResolvedToggle.checked;
  for (const c of state.comments) {
    if (!isRegionAnchor(c.anchor)) continue;
    if (hideResolved && c.resolved) continue;
    const el = document.createElement('div');
    el.className =
      'hc-region' +
      (c.resolved ? ' hc-resolved' : '') +
      (c.id === state.activeCommentId ? ' hc-active' : '');
    el.dataset.commentId = c.id;
    positionRegion(el, c.anchor);
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      setActiveComment(c.id, { scrollSidebar: true });
    });
    imageOverlay.appendChild(el);
  }
}

function renderPdfHighlights() {
  pdfPages.querySelectorAll('.hc-region').forEach((el) => el.remove());
  const hideResolved = hideResolvedToggle.checked;
  for (const c of state.comments) {
    if (!isRegionAnchor(c.anchor) || !c.anchor.pageNumber) continue;
    if (hideResolved && c.resolved) continue;
    const overlay = pdfPages.querySelector(`.pdf-overlay[data-page-number="${c.anchor.pageNumber}"]`);
    c._anchorOrphaned = !overlay;
    if (!overlay) continue;
    const el = document.createElement('div');
    el.className =
      'hc-region' +
      (c.resolved ? ' hc-resolved' : '') +
      (c.id === state.activeCommentId ? ' hc-active' : '');
    el.dataset.commentId = c.id;
    positionRegion(el, c.anchor);
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      setActiveComment(c.id, { scrollSidebar: true });
    });
    overlay.appendChild(el);
  }
}

function isRegionAnchor(anchor) {
  return !!anchor && typeof anchor.x === 'number' && typeof anchor.y === 'number';
}

function anchorLabel(anchor) {
  if (!isRegionAnchor(anchor)) return truncate(anchor && anchor.quote, 140);
  if (isVideoDoc()) return typeof anchor.time === 'number' ? `⏱ At ${formatVideoTime(anchor.time)}` : '🎬 Whole video';
  const pct = (v) => `${Math.round(v * 100)}%`;
  const page = anchor.pageNumber ? `Page ${anchor.pageNumber} · ` : '';
  return `📐 ${page}Region at ${pct(anchor.x)}, ${pct(anchor.y)} · ${pct(anchor.w)} × ${pct(anchor.h)}`;
}

// Best-effort dark rendering of the document inside the iframe. Many HTML
// artifacts assume a light background, so when "Dark page" is on we invert the
// whole document and re-invert media (images/video/canvas/etc.) so they keep
// their original colors. It's a heuristic, not a real theme — pages that ship
// their own dark styling generally look better with this left off.
function applyDarkPage() {
  // The iframe element's own background lives in the chrome (outside the
  // inverted document), so flip it too — otherwise a transparent or
  // partial-height page shows light behind/around its content.
  frame.style.background = darkPageToggle.checked ? '#161922' : '';
  const doc = frame.contentDocument;
  if (!doc) return;
  const STYLE_ID = 'hc-dark-page';
  let style = doc.getElementById(STYLE_ID);
  if (!darkPageToggle.checked) {
    if (style) style.remove();
    return;
  }
  if (!style) {
    style = doc.createElement('style');
    style.id = STYLE_ID;
    (doc.head || doc.documentElement).appendChild(style);
  }
  // Force an opaque LIGHT base so the page-wide invert below turns it dark
  // (a dark base would get inverted back to light). invert() then flips the
  // whole document; media is re-inverted so images/video keep real colors.
  style.textContent = `
    html { background-color: #ffffff !important; filter: invert(0.92) hue-rotate(180deg); }
    img, picture, video, canvas, svg, iframe, embed, object,
    [style*="background-image"], [style*="background: url"], [style*="background:url"] {
      filter: invert(1) hue-rotate(180deg) !important;
    }
  `;
}

function onFrameSelection() {
  const doc = frame.contentDocument;
  const sel = doc.getSelection();
  if (!sel || sel.isCollapsed || !sel.toString().trim()) {
    popover.hidden = true;
    return;
  }
  const range = sel.getRangeAt(0);
  const anchor = serializeRange(range, doc.body);
  if (!anchor) {
    popover.hidden = true;
    return;
  }
  state.pendingAnchor = anchor;
  document.getElementById('start-comment').textContent = state.reattachCommentId ? '🔗 Re-attach comment' : '💬 Add comment';
  copySelectionLinkBtn.hidden = false;
  const rect = range.getBoundingClientRect();
  const frameRect = frame.getBoundingClientRect();
  popover.style.top = `${frameRect.top + rect.bottom + window.scrollY + 6}px`;
  popover.style.left = `${frameRect.left + rect.left + window.scrollX}px`;
  popover.hidden = false;
}

const copySelectionLinkBtn = document.getElementById('copy-selection-link');
copySelectionLinkBtn.addEventListener('click', async () => {
  const anchor = state.pendingAnchor;
  if (!anchor || isRegionAnchor(anchor)) return;
  popover.hidden = true;
  if (await copyText(viewerLink(DocAnchors.quoteFragment(anchor)))) flash('Link to selection copied');
});

document.getElementById('start-comment').addEventListener('click', async () => {
  if (!state.pendingAnchor) return;
  popover.hidden = true;
  if (state.reattachCommentId) {
    if (await reattachComment(state.reattachCommentId, state.pendingAnchor)) {
      state.reattachCommentId = null;
      state.pendingAnchor = null;
    }
    return;
  }
  openComposerForNewComment(state.pendingAnchor);
});

async function reattachComment(commentId, anchor) {
  const res = await fetch(`api/file/comments/${commentId}${apiQS}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authorHeaders() },
    body: JSON.stringify({ anchor }),
  });
  if (!res.ok) {
    flash('Failed to re-attach comment');
    return false;
  }
  const updated = await res.json();
  const comment = state.comments.find((c) => c.id === commentId);
  Object.assign(comment, updated);
  delete comment._anchorOrphaned;
  renderHighlights();
  renderSidebar();
  setActiveComment(commentId, { scrollFrame: true, scrollSidebar: true });
  flash('Comment re-attached');
  return true;
}

function openComposerForNewComment(anchor) {
  setCommentsOpen(true);
  const existing = commentsList.querySelector('.composer-host');
  if (existing) existing.remove();
  const host = document.createElement('div');
  host.className = 'thread composer-host';
  const composer = composerTemplate.content.firstElementChild.cloneNode(true);
  composer.querySelector('.composer-quote').textContent = isRegionAnchor(anchor)
    ? anchorLabel(anchor)
    : `“${truncate(anchor.quote, 140)}”`;
  const ta = composer.querySelector('textarea');
  ta.focus();
  wireMarkdownPreview(ta, composer.querySelector('.markdown-preview'));
  composer.querySelector('[data-action="cancel"]').addEventListener('click', () => {
    host.remove();
    state.pendingAnchor = null;
    clearDraftRegion();
  });
  composer.querySelector('[data-action="save"]').addEventListener('click', async () => {
    const text = ta.value.trim();
    if (!text) return;
    await createComment(anchor, text, composer.querySelector('[data-field="question"]').checked);
    host.remove();
    state.pendingAnchor = null;
    clearDraftRegion();
  });
  host.appendChild(composer);
  commentsList.prepend(host);
  ta.focus();
}

async function createComment(anchor, text, question = false) {
  const res = await fetch(`api/file/comments${apiQS}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ anchor, text, author: authorInput.value || 'Anonymous', ...(question ? { question } : {}) }),
  });
  if (!res.ok) {
    flash('Failed to create comment');
    return;
  }
  const comment = await res.json();
  state.comments.push(comment);
  renderHighlights();
  renderSidebar();
  setActiveComment(comment.id, { scrollSidebar: true });
}

async function addReply(commentId, text) {
  const res = await fetch(`api/file/comments/${commentId}/replies${apiQS}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // A reviewer's reply in the viewer always reopens the thread.
    body: JSON.stringify({ text, author: authorInput.value || 'Anonymous', reopen: true }),
  });
  if (!res.ok) {
    flash('Failed to reply');
    return;
  }
  const reply = await res.json();
  const c = state.comments.find((c) => c.id === commentId);
  c.replies.push(reply);
  c.resolved = false;
  renderHighlights();
  renderSidebar();
}

async function setResolved(commentId, resolved) {
  const res = await fetch(`api/file/comments/${commentId}${apiQS}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authorHeaders() },
    body: JSON.stringify({ resolved }),
  });
  if (!res.ok) return;
  const updated = await res.json();
  const c = state.comments.find((c) => c.id === commentId);
  Object.assign(c, updated);
  renderHighlights();
  renderSidebar();
}

async function deleteComment(commentId) {
  const res = await fetch(`api/file/comments/${commentId}${apiQS}`, {
    method: 'DELETE',
    headers: authorHeaders(),
  });
  if (!res.ok) {
    flash('Failed to delete comment');
    return;
  }
  const data = await res.json();
  state.comments = state.comments.filter((c) => c.id !== commentId);
  state.deletedComments = state.deletedComments.filter((c) => c.id !== commentId);
  state.deletedComments.push(data.comment);
  renderHighlights();
  renderSidebar();
  flash('Comment deleted', {
    label: 'Restore',
    action: () => restoreComment(commentId),
  });
}

async function restoreComment(commentId) {
  const res = await fetch(`api/file/comments/${commentId}${apiQS}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...authorHeaders() },
    body: JSON.stringify({ deleted: false }),
  });
  if (!res.ok) {
    flash('Failed to restore comment');
    return;
  }
  const comment = await res.json();
  state.deletedComments = state.deletedComments.filter((c) => c.id !== commentId);
  state.comments.push(comment);
  renderHighlights();
  renderSidebar();
  setActiveComment(comment.id, { scrollSidebar: true, scrollFrame: true });
  flash('Comment restored');
}

async function loadDeletedComments() {
  try {
    const res = await fetch(`api/file/comments${apiQS}&status=deleted`);
    if (!res.ok) throw new Error();
    state.deletedComments = (await res.json()).comments;
  } catch {
    flash('Failed to load deleted comments');
  }
}

function serializeRange(range, root) {
  const startIdx = textOffsetOf(range.startContainer, range.startOffset, root);
  const endIdx = textOffsetOf(range.endContainer, range.endOffset, root);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) return null;
  const fullText = collectText(root);
  const quote = fullText.slice(startIdx, endIdx);
  return {
    startIdx,
    length: endIdx - startIdx,
    quote,
    contextBefore: fullText.slice(Math.max(0, startIdx - 40), startIdx),
    contextAfter: fullText.slice(endIdx, endIdx + 40),
  };
}

function textOffsetOf(node, offset, root) {
  if (node !== root && !root.contains(node)) return -1;
  const range = root.ownerDocument.createRange();
  try {
    range.setStart(root, 0);
    range.setEnd(node, offset);
  } catch {
    return -1;
  }
  return collectText(range.cloneContents()).length;
}

// Pages with scripts: tell the server which text anchors the running page
// still contains, so agents reading the API see the same "text changed"
// state as the viewer. Tied to the version this frame loaded.
function scheduleAnchorReport() {
  clearTimeout(anchorReportTimer);
  if (!state.meta.scripted) return;
  const modifiedAt = lastDocModifiedAt;
  anchorReportTimer = setTimeout(() => reportAnchorStatus(modifiedAt), ANCHOR_REPORT_DELAY_MS);
}

async function reportAnchorStatus(modifiedAt) {
  const doc = frameDocument();
  if (!doc || modifiedAt !== lastDocModifiedAt) return;
  const fullText = collectText(doc.body);
  const stale = [];
  const live = [];
  for (const c of state.comments) {
    if (isRegionAnchor(c.anchor) || typeof c.anchor.startIdx !== 'number') continue;
    const found = !!AnchorResolver.resolveAnchor(fullText, c.anchor);
    if (found && c.anchor.stale) live.push(c.id);
    else if (!found && !c.anchor.stale) stale.push(c.id);
  }
  if (!stale.length && !live.length) return;
  try {
    await fetch(`api/file/anchor-status${apiQS}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modifiedAt, stale, live }),
    });
  } catch {}
}

function collectText(root) {
  let out = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let n;
  while ((n = walker.nextNode())) out += n.nodeValue;
  return out;
}

function clearHighlights() {
  const doc = frame.contentDocument;
  if (!doc || !doc.body) return;
  const spans = Array.from(doc.querySelectorAll('.hc-highlight'));
  for (const span of spans) {
    const parent = span.parentNode;
    while (span.firstChild) parent.insertBefore(span.firstChild, span);
    parent.removeChild(span);
  }
  doc.querySelectorAll('.hc-nearest').forEach((el) => el.remove());
  doc.body.normalize();
}

function renderHighlights() {
  if (isImageDoc()) return renderImageHighlights();
  if (isPdfDoc()) return renderPdfHighlights();
  if (isVideoDoc()) return;
  const doc = frame.contentDocument;
  if (!doc || !doc.body) return;
  clearHighlights();
  doc.querySelectorAll('.hc-image-region').forEach((el) => el.remove());
  const hideResolved = hideResolvedToggle.checked;
  const fullText = collectText(doc.body);
  const resolved = [];
  const nearestMarkers = [];
  for (const c of state.comments) {
    if (hideResolved && c.resolved) continue;
    if (isRegionAnchor(c.anchor)) {
      const image = inlineImageForAnchor(doc, c.anchor);
      c._anchorOrphaned = !image;
      if (!image) continue;
      const el = doc.createElement('div');
      el.className =
        'hc-image-region' +
        (c.resolved ? ' hc-resolved' : '') +
        (c.id === state.activeCommentId ? ' hc-active' : '');
      el.dataset.commentId = c.id;
      positionInlineRegion(el, image, c.anchor);
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        setActiveComment(c.id, { scrollSidebar: true });
      });
      doc.body.appendChild(el);
      continue;
    }
    // On a page with scripts the server can't see all the text, so the
    // running page decides whether the quote is still there.
    const r = c.anchor.stale && !state.meta.scripted ? null : AnchorResolver.resolveAnchor(fullText, c.anchor);
    c._anchorOrphaned = !r;
    const nearest = r ? null : AnchorResolver.nearestPosition(fullText, c.anchor);
    c._nearestIdx = nearest ? nearest.startIdx : undefined;
    if (nearest) nearestMarkers.push({ comment: c, startIdx: nearest.startIdx });
    if (!r) continue;
    resolved.push({ comment: c, startIdx: r.startIdx, length: r.length });
  }
  resolved.sort((a, b) => a.startIdx - b.startIdx);
  for (const r of resolved) {
    applyHighlight(doc.body, r.comment, r.startIdx, r.length);
  }
  // Markers add no text, so the offsets above stay valid while inserting them.
  for (const m of nearestMarkers) insertNearestMarker(doc.body, m.comment, m.startIdx);
  paintLinkTarget();
}

// A comment whose text was removed gets a small marker where that text most
// likely was, so readers can still see roughly what it was about.
function insertNearestMarker(root, comment, idx) {
  const doc = root.ownerDocument;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let total = 0;
  let target = null;
  let offset = 0;
  let n;
  while ((n = walker.nextNode())) {
    const end = total + n.nodeValue.length;
    target = n;
    offset = Math.min(n.nodeValue.length, Math.max(0, idx - total));
    if (idx < end) break;
    total = end;
  }
  const marker = doc.createElement('span');
  marker.className = 'hc-nearest' + (comment.resolved ? ' hc-resolved' : '');
  marker.dataset.commentId = comment.id;
  marker.title = `Commented text was removed: “${truncate(comment.anchor.quote || '', 140)}”`;
  if (!target) return root.appendChild(marker);
  // Text inside SVG, scripts, or form fields can't host an HTML element;
  // put the marker just before that element instead.
  const host = target.parentNode.closest('svg, script, style, textarea, title');
  if (host) return host.parentNode.insertBefore(marker, host);
  target.parentNode.insertBefore(marker, offset ? target.splitText(offset) : target);
}

function applyHighlight(root, comment, startIdx, length) {
  const endIdx = startIdx + length;
  const wraps = [];
  let total = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  const nodes = [];
  let n;
  while ((n = walker.nextNode())) nodes.push(n);
  for (const node of nodes) {
    const nodeStart = total;
    const nodeEnd = total + node.nodeValue.length;
    total = nodeEnd;
    if (nodeEnd <= startIdx || nodeStart >= endIdx) continue;
    const s = Math.max(0, startIdx - nodeStart);
    const e = Math.min(node.nodeValue.length, endIdx - nodeStart);
    if (s >= e) continue;
    wraps.push({ node, start: s, end: e });
  }
  for (const w of wraps) {
    wrapTextNodeRange(w.node, w.start, w.end, comment);
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function wrapTextNodeRange(node, start, end, comment) {
  const doc = node.ownerDocument;
  const text = node.nodeValue;
  const before = text.slice(0, start);
  const middle = text.slice(start, end);
  const after = text.slice(end);
  // Inside inline SVG an HTML <span> is foreign content the SVG renderer
  // won't draw, which makes the wrapped text vanish — use a <tspan> there.
  const inSvgText = node.parentNode.namespaceURI === SVG_NS;
  const span = inSvgText ? doc.createElementNS(SVG_NS, 'tspan') : doc.createElement('span');
  // setAttribute, not .className — on SVG elements className is a read-only
  // SVGAnimatedString and plain assignment is silently ignored.
  span.setAttribute('class', 'hc-highlight' + (comment.resolved ? ' hc-resolved' : ''));
  span.dataset.commentId = comment.id;
  span.textContent = middle;
  const parent = node.parentNode;
  if (before) parent.insertBefore(doc.createTextNode(before), node);
  parent.insertBefore(span, node);
  if (after) parent.insertBefore(doc.createTextNode(after), node);
  parent.removeChild(node);
}

function renderSidebar() {
  updateAgentDispatch();
  const openCount = state.comments.filter((c) => !c.resolved).length;
  document.getElementById('comment-count').textContent = openCount;
  toggleCommentsBtn.setAttribute('aria-label', `Comments, ${openCount} open`);
  commentsList.innerHTML = '';
  const filter = filterSelect.value;
  let comments = filter === 'deleted' ? [...state.deletedComments] : [...state.comments];
  if (filter === 'open') comments = comments.filter((c) => !c.resolved);
  if (filter === 'resolved') comments = comments.filter((c) => c.resolved);
  comments.sort(compareComments);
  if (!comments.length) {
    const empty = document.createElement('div');
    empty.className = 'muted empty';
    empty.textContent = filter === 'deleted'
      ? 'No deleted comments.'
      : isImageDoc()
      ? 'No comments yet. Drag a box on the image to add one.'
      : isPdfDoc()
      ? 'No comments yet. Drag a box on a PDF page to add one.'
      : isVideoDoc()
      ? 'No comments yet. Pause where you want to comment and click Comment at, or comment on the whole video.'
      : 'No comments yet. Select text, or drag a box on an image, to add one.';
    commentsList.appendChild(empty);
    return;
  }
  for (const c of comments) {
    commentsList.appendChild(renderThread(c));
  }
  if (state.activeCommentId) {
    const el = commentsList.querySelector(`[data-thread-id="${state.activeCommentId}"]`);
    if (el) el.classList.add('active');
  }
}

function renderThread(comment) {
  const wrap = document.createElement('div');
  const deleted = !!comment.deletedAt;
  const orphaned = state.meta.scripted ? comment._anchorOrphaned : comment.anchor.stale || comment._anchorOrphaned;
  wrap.className = 'thread' + (comment.resolved ? ' resolved' : '') + (orphaned ? ' orphaned' : '') + (deleted ? ' deleted' : '');
  wrap.dataset.threadId = comment.id;
  wrap.addEventListener('click', (e) => {
    if (e.target.closest('button, textarea, input')) return;
    setActiveComment(comment.id, { scrollFrame: true });
  });
  const quoteHtml = isRegionAnchor(comment.anchor)
    ? escapeHtml(anchorLabel(comment.anchor))
    : `“${escapeHtml(truncate(comment.anchor.quote, 140))}”`;
  const header = document.createElement('div');
  header.className = 'thread-header';
  header.innerHTML = `
    <div class="thread-quote">${quoteHtml}${orphaned ? `<span class="orphan-badge">${isVideoDoc() ? 'video changed' : 'text changed'}</span>` : ''}${deleted ? '<span class="deleted-badge">deleted</span>' : ''}</div>
    <div class="thread-meta">
      <strong>${escapeHtml(comment.author)}</strong>
      ${comment.question ? '<span class="question-badge" title="The agent answers in a reply instead of editing">Question</span>' : ''}
      <span>${formatDate(comment.createdAt)}</span>
    </div>
  `;
  wrap.appendChild(header);

  if (orphaned) {
    const notice = document.createElement('div');
    notice.className = 'orphan-notice';
    notice.textContent = isVideoDoc()
      ? 'The video was replaced after this comment, so this moment may now show something else. Check it, scrub to the right moment if needed, then click Set to current time.'
      : isRegionAnchor(comment.anchor)
      ? isPdfDoc()
        ? 'The selected page is no longer in this version of the PDF, so there is no region to show.'
        : 'The selected image is no longer in this version of the document, so there is no region to show.'
      : typeof comment._nearestIdx === 'number'
      ? 'The selected text is no longer in this version of the document. A dashed “removed text” marker shows where it most likely was.'
      : 'The selected text is no longer in this version of the document, so there is no highlight to show.';
    wrap.appendChild(notice);
  }

  const body = document.createElement('div');
  body.className = 'thread-body markdown-body';
  body.innerHTML = renderMarkdown(comment.text);
  wrap.appendChild(body);

  for (const r of comment.replies || []) {
    const reply = document.createElement('div');
    reply.className = 'reply';
    reply.innerHTML = `
      <div class="reply-meta"><strong>${escapeHtml(r.author)}</strong> · ${formatDate(r.createdAt)}</div>
      <div class="reply-body markdown-body"></div>
    `;
    reply.querySelector('.reply-body').innerHTML = renderMarkdown(r.text);
    wrap.appendChild(reply);
  }

  const actions = document.createElement('div');
  actions.className = 'thread-actions';
  // In owner-only mode the server lets only a comment's author delete or
  // restore it, so other viewers don't get those buttons.
  const mayChange =
    !state.meta || state.meta.mutations !== 'owner' ||
    (!!signedInUser && String(comment.author || '').toLowerCase() === signedInUser.toLowerCase());
  if (deleted) {
    if (!mayChange) return wrap;
    const restoreBtn = document.createElement('button');
    restoreBtn.className = 'secondary';
    restoreBtn.textContent = 'Restore';
    restoreBtn.addEventListener('click', () => restoreComment(comment.id));
    actions.appendChild(restoreBtn);
    wrap.appendChild(actions);
    return wrap;
  }
  const replyBtn = document.createElement('button');
  replyBtn.className = 'secondary';
  replyBtn.textContent = 'Reply';
  replyBtn.addEventListener('click', () => openReplyBox(wrap, comment.id));
  const resolveBtn = document.createElement('button');
  resolveBtn.className = 'secondary';
  resolveBtn.textContent = comment.resolved ? 'Reopen' : 'Resolve';
  resolveBtn.addEventListener('click', () => setResolved(comment.id, !comment.resolved));
  const delBtn = document.createElement('button');
  delBtn.className = 'link-button danger';
  delBtn.textContent = 'Delete';
  delBtn.addEventListener('click', () => deleteComment(comment.id));
  const linkBtn = document.createElement('button');
  linkBtn.className = 'secondary';
  linkBtn.textContent = 'Link';
  linkBtn.title = 'Copy a link to this comment';
  linkBtn.addEventListener('click', () => copyCommentLink(comment.id));
  actions.appendChild(replyBtn);
  actions.appendChild(resolveBtn);
  actions.appendChild(linkBtn);
  if (orphaned && isVideoDoc()) {
    const retimeBtn = document.createElement('button');
    retimeBtn.className = 'secondary';
    retimeBtn.textContent = 'Set to current time';
    retimeBtn.title = 'Attach this comment to the moment the video is paused at';
    retimeBtn.addEventListener('click', () => reattachComment(comment.id, videoAnchor(true)));
    actions.appendChild(retimeBtn);
  } else if (orphaned) {
    const reattachBtn = document.createElement('button');
    reattachBtn.className = 'secondary';
    reattachBtn.textContent = 'Re-attach';
    reattachBtn.title = 'Select replacement text or draw a replacement region in the document';
    reattachBtn.addEventListener('click', () => {
      state.reattachCommentId = comment.id;
      state.pendingAnchor = null;
      flash('Select replacement text or drag a region, then click Re-attach comment.');
      (isPdfDoc() ? pdfStage : frame).focus();
    });
    actions.appendChild(reattachBtn);
  }
  if (mayChange) actions.appendChild(delBtn);
  wrap.appendChild(actions);
  return wrap;
}

function openReplyBox(threadEl, commentId) {
  if (threadEl.querySelector('.reply-composer')) return;
  const box = document.createElement('div');
  box.className = 'reply-composer';
  box.innerHTML = `
    <textarea rows="2" placeholder="Reply… (markdown supported)"></textarea>
    <div class="markdown-preview" hidden></div>
    <div class="composer-actions">
      <span class="composer-hint">Markdown supported</span>
      <button data-action="cancel" class="secondary">Cancel</button>
      <button data-action="save">Reply</button>
    </div>
  `;
  threadEl.appendChild(box);
  const ta = box.querySelector('textarea');
  ta.focus();
  wireMarkdownPreview(ta, box.querySelector('.markdown-preview'));
  box.querySelector('[data-action="cancel"]').addEventListener('click', () => box.remove());
  box.querySelector('[data-action="save"]').addEventListener('click', async () => {
    const text = ta.value.trim();
    if (!text) return;
    await addReply(commentId, text);
  });
}

function positionSortKey(comment) {
  const anchor = comment.anchor;
  // Whole-video comments first, then timestamped ones in playback order.
  if (isVideoDoc()) return typeof anchor.time === 'number' ? 1 + anchor.time : 0;
  if (isRegionAnchor(anchor)) return (anchor.pageNumber || anchor.imageIndex || 0) * 1e9 + anchor.y * 1e6 + anchor.x * 1e3;
  // A comment whose text is gone sorts where its nearest-position marker sits.
  if (typeof comment._nearestIdx === 'number') return comment._nearestIdx;
  return anchor && typeof anchor.startIdx === 'number' ? anchor.startIdx : 0;
}

function lastActivity(comment) {
  return [comment.createdAt, ...(comment.replies || []).map((r) => r.createdAt)]
    .filter(Boolean).sort().pop() || '';
}

// ISO timestamps compare correctly as strings; ties fall back to document order.
function compareComments(a, b) {
  const byPosition = positionSortKey(a) - positionSortKey(b);
  switch (commentSortSelect.value) {
    case 'newest': return (b.createdAt || '').localeCompare(a.createdAt || '') || byPosition;
    case 'oldest': return (a.createdAt || '').localeCompare(b.createdAt || '') || byPosition;
    case 'activity': return lastActivity(b).localeCompare(lastActivity(a)) || byPosition;
    default: return byPosition;
  }
}

function setActiveComment(commentId, opts = {}) {
  if (commentId && opts.scrollSidebar) setCommentsOpen(true);
  state.activeCommentId = commentId;
  if (isImageDoc()) {
    imageOverlay.querySelectorAll('.hc-region.hc-active').forEach((el) => el.classList.remove('hc-active'));
    if (commentId) {
      const target = imageOverlay.querySelector(`.hc-region[data-comment-id="${commentId}"]`);
      if (target) {
        target.classList.add('hc-active');
        if (opts.scrollFrame) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }
  if (isVideoDoc()) {
    pageVideo.classList.toggle('hc-active', !!commentId);
    const comment = commentId && state.comments.find((c) => c.id === commentId);
    if (comment && typeof comment.anchor.time === 'number' && opts.scrollFrame) {
      pageVideo.pause();
      pageVideo.currentTime = comment.anchor.time;
    }
    if (commentId && opts.scrollFrame) pageVideo.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  if (isPdfDoc()) {
    pdfPages.querySelectorAll('.hc-region.hc-active').forEach((el) => el.classList.remove('hc-active'));
    if (commentId) {
      const target = pdfPages.querySelector(`.hc-region[data-comment-id="${commentId}"]`);
      if (target) {
        target.classList.add('hc-active');
        if (opts.scrollFrame) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }
  const doc = frame.contentDocument;
  if (doc && !isImageDoc() && !isPdfDoc() && !isVideoDoc()) {
    doc.querySelectorAll('.hc-highlight.hc-active, .hc-nearest.hc-active, .hc-image-region.hc-active').forEach((el) => el.classList.remove('hc-active'));
    if (commentId) {
      const target = doc.querySelector(`.hc-highlight[data-comment-id="${commentId}"], .hc-nearest[data-comment-id="${commentId}"], .hc-image-region[data-comment-id="${commentId}"]`);
      if (target) {
        target.classList.add('hc-active');
        if (opts.scrollFrame) {
          const comment = state.comments.find((candidate) => candidate.id === commentId);
          const image = comment && isRegionAnchor(comment.anchor) && inlineImageForAnchor(doc, comment.anchor);
          (image || target).scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    }
  }
  commentsList.querySelectorAll('.thread.active').forEach((el) => el.classList.remove('active'));
  if (commentId) {
    const el = commentsList.querySelector(`[data-thread-id="${commentId}"]`);
    if (el) {
      el.classList.add('active');
      if (opts.scrollSidebar) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function encodePath(rel) {
  return rel.split('/').map(encodeURIComponent).join('/');
}

// renderMarkdown comes from /markdown.js (shared with the server).

function wireMarkdownPreview(textarea, previewEl) {
  if (!textarea || !previewEl) return;

  const showPreview = () => {
    const val = textarea.value;
    if (!val.trim()) return;
    previewEl.innerHTML = renderMarkdown(val);
    previewEl.hidden = false;
    textarea.hidden = true;
  };

  const showEditor = () => {
    textarea.hidden = false;
    previewEl.hidden = true;
    textarea.focus();
  };

  textarea.addEventListener('blur', () => {
    setTimeout(() => {
      if (!document.body.contains(textarea)) return;
      if (document.activeElement === textarea) return;
      showPreview();
    }, 0);
  });

  previewEl.addEventListener('click', showEditor);
}

function truncate(s, n) {
  s = String(s || '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function formatDate(iso) {
  const d = new Date(iso);
  return d.toLocaleString();
}

let flashTimer;
function flash(msg, option) {
  let el = document.getElementById('flash');
  if (!el) {
    el = document.createElement('div');
    el.id = 'flash';
    el.className = 'flash';
    document.body.appendChild(el);
  }
  el.replaceChildren(document.createTextNode(msg));
  el.classList.toggle('has-action', !!option);
  if (option) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = option.label;
    button.addEventListener('click', () => {
      el.classList.remove('visible');
      option.action();
    }, { once: true });
    el.appendChild(button);
  }
  el.classList.add('visible');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => el.classList.remove('visible'), option ? 6000 : 1600);
}
