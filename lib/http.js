'use strict';
// The HTTP layer of server.js, on node:http alone: routing, request bodies
// with size limits, file sending (conditional and range requests), static
// files, and error pages. It reproduces the subset of Express 4 behavior the
// app used, so status codes, headers and bodies stay as they were, without
// any third-party package.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ENV = process.env.NODE_ENV || 'development';

// ----- Small helpers -----

// An Error carrying an HTTP status, named after it like "NotFoundError".
function httpError(status, props = {}) {
  const err = new Error(props.message || http.STATUS_CODES[status]);
  err.name = http.STATUS_CODES[status].replace(/\W/g, '') + 'Error';
  return Object.assign(err, { status, statusCode: status }, props);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// Percent-encodes what is not allowed in a URL, leaving valid %XX escapes,
// so a Location header or error page never carries raw control characters.
function encodeUrl(url) {
  return String(url)
    .replace(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF]([^\uDC00-\uDFFF]|$)/g, '$1\uFFFD$2')
    .replace(/(?:[^\x21\x23-\x3B\x3D\x3F-\x5F\x61-\x7A\x7C\x7E]|%(?:[^0-9A-Fa-f]|[0-9A-Fa-f][^0-9A-Fa-f]|$))+/g, encodeURI);
}

// Extension → Content-Type. A fixed table: anything unlisted is sent as
// application/octet-stream. The values are the ones Express 4 sent.
const MIME_TYPES = {
  html: 'text/html', htm: 'text/html', xhtml: 'application/xhtml+xml',
  md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', csv: 'text/csv',
  css: 'text/css', js: 'application/javascript', mjs: 'application/javascript',
  json: 'application/json', map: 'application/json', xml: 'application/xml',
  yaml: 'text/yaml', yml: 'text/yaml', wasm: 'application/wasm', pdf: 'application/pdf',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
  tif: 'image/tiff', tiff: 'image/tiff',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  zip: 'application/zip', gz: 'application/gzip',
};

function mimeType(name) {
  const ext = String(name).replace(/^.*[./\\]/, '').toLowerCase();
  return Object.hasOwn(MIME_TYPES, ext) ? MIME_TYPES[ext] : 'application/octet-stream';
}

const hasUtf8Charset = (type) => /^text\/|^application\/(javascript|json)/.test(type);

// "attachment" plus the file name, quoted when it is printable Latin-1, and
// also RFC 5987-encoded when it is not (or looks percent-encoded).
function contentDisposition(filename) {
  const name = path.basename(filename);
  const fallback = name.replace(/[^\x20-\x7e\xa0-\xff]/g, '?');
  const quotable = /^[\x20-\x7e\x80-\xff]+$/.test(name);
  const hasFallback = fallback !== name;
  let header = 'attachment';
  if (quotable || hasFallback) header += `; filename="${(hasFallback ? fallback : name).replace(/([\\"])/g, '\\$1')}"`;
  if (hasFallback || !quotable || /%[0-9A-Fa-f]{2}/.test(name)) {
    const encoded = encodeURIComponent(name).replace(
      /[\x00-\x20"'()*,/:;<=>?@[\\\]{}\x7f]/g,
      (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
    );
    header += `; filename*=UTF-8''${encoded}`;
  }
  return header;
}

// ----- Caching: ETags and conditional requests -----

function bodyEtag(buf) {
  const hash = buf.length ? crypto.createHash('sha1').update(buf).digest('base64').slice(0, 27) : '2jmj7l5rSw0yVb/vlWAYkK/YBwk';
  return `W/"${buf.length.toString(16)}-${hash}"`;
}

const tokenList = (value) => value.split(',').map((t) => t.replace(/^ +| +$/g, ''));
const etagMatches = (list, etag) => list.some((m) => m === etag || m === 'W/' + etag || 'W/' + m === etag);

// Whether the client's cached copy (If-None-Match / If-Modified-Since) is
// still current for a response carrying these ETag and Last-Modified values.
function isFresh(reqHeaders, etag, lastModified) {
  const modifiedSince = reqHeaders['if-modified-since'];
  const noneMatch = reqHeaders['if-none-match'];
  if (!modifiedSince && !noneMatch) return false;
  const cacheControl = reqHeaders['cache-control'];
  if (cacheControl && /(?:^|,)\s*?no-cache\s*?(?:,|$)/.test(cacheControl)) return false;
  if (noneMatch && noneMatch !== '*') {
    if (!etag || !etagMatches(tokenList(noneMatch), etag)) return false;
  }
  if (modifiedSince) {
    if (!lastModified || !(Date.parse(lastModified) <= Date.parse(modifiedSince))) return false;
  }
  return true;
}

// ----- Request bodies -----

// Calls `then` once the request has been read to the end, discarding what
// is left of its body, so a client still sending gets the answer instead of
// a reset connection.
function afterRequest(req, then) {
  if (req.complete || req.destroyed) return then();
  let called = false;
  const once = () => called || ((called = true), then());
  req.on('end', once);
  req.on('close', once);
  req.resume();
}

// Reads the whole body into a Buffer. Past `limit` bytes (or when
// Content-Length already says so) the rest is discarded unread and the
// result is a 413. Compressed bodies are refused rather than inflated.
function readBody(req, limit, done) {
  const encoding = String(req.headers['content-encoding'] || 'identity').toLowerCase();
  if (encoding !== 'identity') {
    const err = httpError(415, { message: `unsupported content encoding "${encoding}"`, type: 'encoding.unsupported' });
    return afterRequest(req, () => done(err));
  }
  const declared = req.headers['content-length'];
  const tooLarge = () => {
    const err = httpError(413, { message: 'request entity too large', type: 'entity.too.large', limit });
    afterRequest(req, () => done(err));
  };
  if (declared !== undefined && parseInt(declared, 10) > limit) return tooLarge();
  let chunks = [];
  let received = 0;
  let finished = false;
  const finish = (fn) => {
    if (finished) return;
    finished = true;
    req.removeListener('data', onData);
    fn();
  };
  const onData = (chunk) => {
    received += chunk.length;
    if (received > limit) {
      chunks = null;
      return finish(tooLarge);
    }
    chunks.push(chunk);
  };
  req.on('data', onData);
  req.on('end', () => finish(() => done(null, Buffer.concat(chunks, received))));
  const aborted = () => finish(() => done(httpError(400, { message: 'request aborted', type: 'request.aborted' })));
  req.on('error', aborted);
  req.on('close', () => req.complete || aborted());
}

const hasBody = (req) => req.headers['transfer-encoding'] !== undefined || !isNaN(req.headers['content-length']);

// JSON.parse, but only an object or array at the top level. The error for
// anything else reads like JSON.parse's own, quoting the offending input.
function parseStrictJson(text) {
  const first = /^[\x20\x09\x0a\x0d]*([^\x20\x09\x0a\x0d])/.exec(text)?.[1];
  if (first === '{' || first === '[') return JSON.parse(text);
  const index = first === undefined ? -1 : text.indexOf(first);
  try {
    JSON.parse(index === -1 ? '' : text.slice(0, index) + '#'.repeat(text.length - index));
  } catch (e) {
    e.message = e.message.replace(/#+/g, (run) => text.substring(index, index + run.length));
    throw e;
  }
}

// JSON bodies (Content-Type application/json) become req.body, which is {}
// otherwise. Only an object or array is accepted at the top level.
function json({ limit }) {
  return (req, res, next) => {
    if (req._body) return next();
    req.body = req.body || {};
    const contentType = String(req.headers['content-type'] || '');
    if (!hasBody(req) || contentType.split(';')[0].trim().toLowerCase() !== 'application/json') return next();
    const charset = (/;\s*charset\s*=\s*"?([^";\s]*)/i.exec(contentType)?.[1] || 'utf-8').toLowerCase();
    if (!charset.startsWith('utf-')) {
      return next(httpError(415, { message: `unsupported charset "${charset.toUpperCase()}"`, type: 'charset.unsupported' }));
    }
    readBody(req, limit, (err, buf) => {
      if (err) return next(err);
      req._body = true;
      let text;
      try {
        text = new TextDecoder(charset).decode(buf);
      } catch {
        return next(httpError(415, { message: `unsupported charset "${charset.toUpperCase()}"`, type: 'charset.unsupported' }));
      }
      if (!text.length) return next();
      try {
        req.body = parseStrictJson(text);
      } catch (e) {
        return next(Object.assign(httpError(400, { message: e.message, type: 'entity.parse.failed' }), { stack: e.stack }));
      }
      next();
    });
  };
}

// Any body, of any Content-Type, as a Buffer in req.body (empty when the
// request has none).
function raw({ limit }) {
  return (req, res, next) => {
    if (req._body) return next();
    if (!hasBody(req)) {
      req.body = Buffer.alloc(0);
      return next();
    }
    readBody(req, limit, (err, buf) => {
      if (err) return next(err);
      req._body = true;
      req.body = buf;
      next();
    });
  };
}

// ----- Sending files -----

// Parses a Range header against a file of `size` bytes: -2 when malformed,
// -1 when nothing is satisfiable, else the ranges (overlapping and adjacent
// ones merged, in request order).
function parseRange(size, header) {
  const eq = header.indexOf('=');
  if (eq === -1) return -2;
  const ranges = [];
  for (const [i, part] of header.slice(eq + 1).split(',').entries()) {
    const [first, last] = part.split('-');
    let start = parseInt(first, 10);
    let end = parseInt(last, 10);
    if (isNaN(start)) {
      start = size - end;
      end = size - 1;
    } else if (isNaN(end)) {
      end = size - 1;
    }
    if (end > size - 1) end = size - 1;
    if (isNaN(start) || isNaN(end) || start > end || start < 0) continue;
    ranges.push({ start, end, index: i });
  }
  if (!ranges.length) return -1;
  const merged = [];
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, r.end);
      prev.index = Math.min(prev.index, r.index);
    } else {
      merged.push({ ...r });
    }
  }
  return merged.sort((a, b) => a.index - b.index).map(({ start, end }) => ({ start, end }));
}

function fileError(err) {
  const notFound = ['ENOENT', 'ENAMETOOLONG', 'ENOTDIR'].includes(err.code);
  return Object.assign(httpError(notFound ? 404 : 500), { code: err.code, cause: err });
}

// Streams the file at the absolute path `abs` with Last-Modified, a weak
// ETag, Cache-Control (unless already set), 304/412 answers to conditional
// requests, and single byte ranges. A file whose name starts with "." is
// never sent. Calls done(err) once: with no error when the response
// finished, with err.status set when it failed before anything was written,
// or with code ECONNABORTED when the client went away.
function sendFile(req, res, abs, { downloadName } = {}, done) {
  let called = false;
  const callback = (err) => {
    if (called) return;
    called = true;
    done(err);
  };
  // Errors before the file is found carry `missing`.
  const missing = (err) => callback(Object.assign(err, { missing: true }));
  if (abs.includes('\0')) return missing(httpError(400));
  if (path.basename(abs).startsWith('.')) return missing(httpError(404));
  fs.stat(abs, (statErr, stat) => {
    if (statErr) return missing(fileError(statErr));
    if (!stat.isFile()) return missing(httpError(404, { code: 'EISDIR' }));
    if (downloadName) res.setHeader('Content-Disposition', contentDisposition(downloadName));
    res.setHeader('Accept-Ranges', 'bytes');
    if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'public, max-age=0');
    const lastModified = stat.mtime.toUTCString();
    const etag = `W/"${stat.size.toString(16)}-${stat.mtime.getTime().toString(16)}"`;
    res.setHeader('Last-Modified', lastModified);
    res.setHeader('ETag', etag);
    if (!res.getHeader('Content-Type')) {
      const type = mimeType(abs);
      res.setHeader('Content-Type', type + (hasUtf8Charset(type) ? '; charset=UTF-8' : ''));
    }

    const h = req.headers;
    if (h['if-match'] || h['if-unmodified-since'] || h['if-modified-since'] || h['if-none-match']) {
      const unmodifiedSince = Date.parse(h['if-unmodified-since']);
      const preconditionFailed = h['if-match']
        ? h['if-match'] !== '*' && !etagMatches(tokenList(h['if-match']), etag)
        : !isNaN(unmodifiedSince) && Date.parse(lastModified) > unmodifiedSince;
      if (preconditionFailed) return callback(httpError(412));
      const cachable = (res.statusCode >= 200 && res.statusCode < 300) || res.statusCode === 304;
      if (cachable && isFresh(h, etag, lastModified)) {
        for (const name of res.getHeaderNames()) {
          if (name.startsWith('content-') && name !== 'content-location') res.removeHeader(name);
        }
        res.statusCode = 304;
        res.end();
        return callback();
      }
    }

    let start = 0;
    let length = stat.size;
    if (/^ *bytes=/.test(h.range || '')) {
      const ifRange = h['if-range'];
      const rangeFresh = !ifRange || (ifRange.includes('"') ? ifRange.includes(etag) : Date.parse(lastModified) <= Date.parse(ifRange));
      const ranges = rangeFresh ? parseRange(stat.size, h.range) : -2;
      if (ranges === -1) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        return callback(httpError(416, { headers: { 'Content-Range': `bytes */${stat.size}` } }));
      }
      if (ranges !== -2 && ranges.length === 1) {
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${ranges[0].start}-${ranges[0].end}/${stat.size}`);
        start = ranges[0].start;
        length = ranges[0].end - start + 1;
      }
    }
    res.setHeader('Content-Length', length);
    if (req.method === 'HEAD') {
      res.end();
      return callback();
    }

    const stream = fs.createReadStream(abs, { start, end: Math.max(start, start + length - 1) });
    stream.on('error', (err) => {
      stream.destroy();
      callback(fileError(err));
    });
    res.on('finish', () => callback());
    res.on('close', () => {
      stream.destroy();
      if (!res.writableFinished) callback(Object.assign(new Error('Request aborted'), { code: 'ECONNABORTED' }));
    });
    stream.pipe(res);
  });
}

// A directory was requested without its trailing slash: 301 to add it.
function redirectToDirectory(req, res) {
  const q = req.originalUrl.indexOf('?');
  const pathname = (q === -1 ? req.originalUrl : req.originalUrl.slice(0, q)).replace(/^\/{2,}/, '/');
  const location = encodeUrl(pathname + '/' + (q === -1 ? '' : req.originalUrl.slice(q)));
  const body = htmlPage('Redirecting', `Redirecting to ${escapeHtml(location)}`);
  res.statusCode = 301;
  res.setHeader('Content-Type', 'text/html; charset=UTF-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Location', location);
  res.end(body);
}

// Files under `root`, for GET and HEAD. Anything else (no such file, a
// directory, a "..", hidden or undecodable path) falls through to the next
// handler, and a directory redirects to add its trailing slash. A found
// file's errors (412, 416, a failed read) are answered.
function serveStatic(root) {
  root = path.resolve(root);
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let rel;
    try {
      rel = decodeURIComponent(req.path);
    } catch {
      return next();
    }
    const segments = rel.split(/[\\/]/).slice(1);
    if (rel.includes('\0') || segments.some((s) => s.startsWith('.'))) return next();
    // The mount point itself, requested without its trailing slash.
    if (rel === '/' && !req.originalUrl.split('?')[0].endsWith('/')) return redirectToDirectory(req, res);
    if (segments.includes('')) return next();
    const abs = path.join(root, ...segments);
    if (!abs.startsWith(root + path.sep)) return next();
    sendFile(req, res, abs, {}, (err) => {
      if (!err || err.code === 'ECONNABORTED') return;
      if (err.code === 'EISDIR') return redirectToDirectory(req, res);
      if (res.headersSent) return res.destroy();
      if (err.missing && err.status < 500) next();
      else next(err);
    });
  };
}

// ----- Request and response -----

// The query string as an object: repeated keys become arrays, everything
// else a string. Keys are never parsed into nested objects.
function parseQuery(url) {
  const query = Object.create(null);
  const q = url.indexOf('?');
  if (q === -1) return query;
  const decode = (s) => {
    s = s.replace(/\+/g, ' ');
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  for (const part of url.slice(q + 1).split('&', 1000)) {
    const eq = part.indexOf('=');
    const key = decode(eq === -1 ? part : part.slice(0, eq));
    if (!key) continue;
    const value = eq === -1 ? '' : decode(part.slice(eq + 1));
    if (!(key in query)) query[key] = value;
    else if (Array.isArray(query[key])) query[key].push(value);
    else query[key] = [query[key], value];
  }
  return query;
}

// Which of `types` the Accept header ranks highest: the first when the
// header is missing or empty, null when it accepts none. Each type is ranked
// by its best-matching Accept entry (specificity, then quality, then order).
function preferredType(accept, types) {
  if (!accept) return types[0];
  const specs = [];
  for (const [order, part] of accept.split(',').entries()) {
    const m = /^\s*([^\s/;]+)\/([^;\s]+)\s*(?:;(.*))?$/.exec(part);
    if (!m) continue;
    let q = 1;
    const params = {};
    for (const param of (m[3] || '').split(';')) {
      const [key, value = ''] = param.split('=').map((x) => x.trim());
      if (!key) continue;
      const unquoted = value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
      if (key.toLowerCase() === 'q') {
        q = parseFloat(unquoted);
        break;
      }
      params[key.toLowerCase()] = unquoted;
    }
    specs.push({ type: m[1].toLowerCase(), subtype: m[2].toLowerCase(), params, q, order });
  }
  const ranked = types.map((type, index) => {
    const [main, sub] = type.split('/');
    let best = { s: 0, q: 0, order: -1, index };
    for (const spec of specs) {
      if (spec.type !== main && spec.type !== '*') continue;
      if (spec.subtype !== sub && spec.subtype !== '*') continue;
      const keys = Object.keys(spec.params);
      if (keys.length && !keys.every((k) => spec.params[k] === '*' || spec.params[k] === '')) continue;
      const s = (spec.type === main ? 4 : 0) | (spec.subtype === sub ? 2 : 0) | (keys.length ? 1 : 0);
      if ((best.s - s || best.q - spec.q || best.order - spec.order) < 0) best = { s, q: spec.q, order: spec.order, index };
    }
    return best;
  });
  const accepted = ranked.filter((r) => r.q > 0).sort((a, b) => b.q - a.q || b.s - a.s || a.order - b.order || a.index - b.index);
  return accepted.length ? types[accepted[0].index] : null;
}

class Request extends http.IncomingMessage {
  get(name) {
    const key = name.toLowerCase();
    if (key === 'referer' || key === 'referrer') return this.headers.referer || this.headers.referrer;
    return this.headers[key];
  }

  get ip() {
    return this.socket.remoteAddress;
  }

  // The URL path, without the query, relative to the router's mount point.
  get path() {
    const q = this.url.indexOf('?');
    return q === -1 ? this.url : this.url.slice(0, q);
  }

  get fresh() {
    const status = this.res.statusCode;
    if (this.method !== 'GET' && this.method !== 'HEAD') return false;
    if (!((status >= 200 && status < 300) || status === 304)) return false;
    return isFresh(this.headers, this.res.getHeader('ETag'), this.res.getHeader('Last-Modified'));
  }
}

class Response extends http.ServerResponse {
  status(code) {
    this.statusCode = code;
    return this;
  }

  set(field, value) {
    if (field.toLowerCase() === 'content-type' && !/;\s*charset\s*=/i.test(value) && hasUtf8Charset(value.split(';')[0])) {
      value += '; charset=utf-8';
    }
    this.setHeader(field, value);
    return this;
  }

  // A full Content-Type, or an extension such as ".pdf".
  type(value) {
    return this.set('Content-Type', value.includes('/') ? value : mimeType(value));
  }

  // A string (sent as UTF-8, text/html unless a type is set) or a Buffer,
  // with a weak ETag; a request whose cached copy matches gets a 304.
  send(body) {
    let chunk = body;
    if (typeof chunk === 'string') {
      const type = this.getHeader('Content-Type');
      this.setHeader('Content-Type', type ? `${String(type).replace(/;\s*charset\s*=[^;]*/i, '')}; charset=utf-8` : 'text/html; charset=utf-8');
      chunk = Buffer.from(chunk, 'utf8');
    } else if (!this.getHeader('Content-Type')) {
      this.setHeader('Content-Type', 'application/octet-stream');
    }
    this.setHeader('Content-Length', chunk.length);
    if (!this.getHeader('ETag')) this.setHeader('ETag', bodyEtag(chunk));
    if (this.req.fresh) this.statusCode = 304;
    if (this.statusCode === 204 || this.statusCode === 304) {
      for (const name of ['Content-Type', 'Content-Length', 'Transfer-Encoding']) this.removeHeader(name);
      chunk = undefined;
    }
    if (this.req.method === 'HEAD') this.end();
    else this.end(chunk);
    return this;
  }

  json(value) {
    if (!this.getHeader('Content-Type')) this.setHeader('Content-Type', 'application/json');
    return this.send(JSON.stringify(value));
  }

  // A 302 whose short body is text or HTML, whichever the client prefers.
  redirect(url) {
    const location = encodeUrl(url);
    const type = preferredType(this.req.headers.accept, ['text/plain', 'text/html']);
    let body = '';
    if (type === 'text/plain') body = `${http.STATUS_CODES[302]}. Redirecting to ${location}`;
    if (type === 'text/html') body = `<p>${http.STATUS_CODES[302]}. Redirecting to ${escapeHtml(location)}</p>`;
    this.statusCode = 302;
    this.setHeader('Location', location);
    this.setHeader('Vary', 'Accept');
    if (type) this.setHeader('Content-Type', `${type}; charset=utf-8`);
    this.setHeader('Content-Length', Buffer.byteLength(body));
    if (this.req.method === 'HEAD') this.end();
    else this.end(body);
  }

  // Without a callback, a failure goes to the next error handler, and a
  // client that went away is ignored.
  sendFile(abs, done) {
    sendFile(this.req, this, abs, {}, done || this._fileDone());
  }

  download(abs, filename, done) {
    sendFile(this.req, this, abs, { downloadName: filename }, done || this._fileDone());
  }

  _fileDone() {
    const next = this.req.next;
    return (err) => {
      if (!err || err.code === 'ECONNABORTED') return;
      next(err);
    };
  }
}

// ----- Routing -----

// Express 4 path semantics: case-insensitive, an optional trailing slash,
// ":name" matches one path segment. Regular expressions are used as given.
function compilePath(pattern, end) {
  if (pattern instanceof RegExp) return { regexp: pattern, keys: null };
  const keys = [];
  const source = pattern
    .replace(/[.+*?^${}()|[\]\\]/g, '\\$&')
    .replace(/:(\w+)/g, (_, key) => {
      keys.push(key);
      return '([^/]+?)';
    });
  const trailing = pattern.endsWith('/') ? '?' : '/?';
  return { regexp: new RegExp(`^${source}${trailing}${end ? '$' : '(?=/|$)'}`, 'i'), keys };
}

// A matched URL parameter, percent-decoded; undecodable input is the
// client's error (400).
function decodeParam(value) {
  if (typeof value !== 'string' || !value.length) return value;
  try {
    return decodeURIComponent(value);
  } catch (err) {
    throw Object.assign(err, { message: `Failed to decode param '${value}'`, status: 400, statusCode: 400 });
  }
}

// Calls a middleware or error handler (one with four parameters) as
// appropriate for whether an error is pending; a throw becomes that error.
function invoke(fn, err, req, res, next) {
  try {
    if (err) {
      if (fn.length === 4) return fn(err, req, res, next);
    } else if (fn.length < 4) {
      return fn(req, res, next);
    }
  } catch (thrown) {
    return next(thrown);
  }
  next(err);
}

class Router {
  constructor() {
    this.stack = [];
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      this[method] = (pattern, ...handlers) => this.route(method.toUpperCase(), pattern, handlers);
    }
  }

  route(method, pattern, handlers) {
    const { regexp, keys } = compilePath(pattern, true);
    this.stack.push({
      method,
      path: pattern,
      regexp,
      keys,
      handlers,
      match: (pathname) => regexp.test(pathname),
    });
    return this;
  }

  // use(fn), use(router) or use(prefix, fn | router).
  use(prefix, fn) {
    if (fn === undefined) [prefix, fn] = ['/', prefix];
    const router = fn instanceof Router ? fn : null;
    this.stack.push({
      prefix: prefix === '/' ? null : compilePath(prefix, false).regexp,
      path: prefix,
      router,
      fn: router ? (req, res, next) => router.handle(req, res, next) : fn,
    });
    return this;
  }

  handle(req, res, out) {
    let index = 0;
    const next = (err) => {
      const layer = this.stack[index++];
      if (!layer) return out(err);
      const pathname = req.path;

      if (!layer.method) {
        const matched = layer.prefix ? layer.prefix.exec(pathname) : [''];
        if (!matched) return next(err);
        if (!matched[0]) return invoke(layer.fn, err, req, res, next);
        // Mounted: the handler sees the URL with the prefix removed.
        const url = req.url;
        req.url = url.slice(matched[0].length);
        if (req.url[0] !== '/') req.url = '/' + req.url;
        return invoke(layer.fn, err, req, res, (e) => {
          req.url = url;
          next(e);
        });
      }

      const m = layer.regexp.exec(pathname);
      if (!m) return next(err);
      if (err) return next(err);
      const params = {};
      try {
        m.slice(1).forEach((value, i) => (params[layer.keys ? layer.keys[i] : i] = decodeParam(value)));
      } catch (e) {
        return next(e);
      }
      if (layer.method !== req.method && !(layer.method === 'GET' && req.method === 'HEAD')) return next();
      req.params = params;
      req.next = next;
      let i = 0;
      const step = (e) => {
        if (e) return next(e);
        const handler = layer.handlers[i++];
        if (!handler) return next();
        invoke(handler, null, req, res, step);
      };
      step();
    };
    next();
  }
}

// ----- Application -----

function htmlPage(title, message) {
  return (
    '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
    `<title>${title}</title>\n</head>\n<body>\n<pre>${message}</pre>\n</body>\n</html>\n`
  );
}

// What happens when no route answered: a 404 naming the method and path, or
// the error's status. Outside NODE_ENV=production the page shows the error's
// stack, and every error is logged to stderr (except NODE_ENV=test).
function finalHandler(req, res, err) {
  let status = 404;
  let message;
  let headers = null;
  if (err) {
    const own = [err.status, err.statusCode].find((s) => typeof s === 'number' && s >= 400 && s < 600);
    status = own || (res.statusCode >= 400 && res.statusCode < 600 ? res.statusCode : 500);
    if (err.headers && typeof err.headers === 'object') headers = err.headers;
    if (ENV !== 'test') console.error(err.stack || String(err));
    message = (ENV !== 'production' && (err.stack || String(err))) || http.STATUS_CODES[status];
  } else {
    message = `Cannot ${req.method} ${encodeUrl(req.originalUrl.split('?')[0])}`;
  }
  if (res.headersSent) return req.socket.destroy();
  afterRequest(req, () => writeError(req, res, status, headers, message));
}

function writeError(req, res, status, headers, message) {
  const body = htmlPage('Error', escapeHtml(message).replace(/\n/g, '<br>').replace(/\x20{2}/g, ' &nbsp;'));
  res.statusCode = status;
  for (const name of ['Content-Encoding', 'Content-Language', 'Content-Range']) res.removeHeader(name);
  for (const [name, value] of Object.entries(headers || {})) res.setHeader(name, value);
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  if (req.method === 'HEAD') res.end();
  else res.end(body);
}

// A request handler with Router's methods and listen(), like an Express app.
function createApp() {
  const router = new Router();
  const app = (req, res) => {
    Object.setPrototypeOf(req, Request.prototype);
    Object.setPrototypeOf(res, Response.prototype);
    req.res = res;
    res.req = req;
    // An absolute-form target (from a proxy) is routed by its path.
    if (!req.url.startsWith('/')) {
      try {
        const u = new URL(req.url);
        req.url = u.pathname + u.search;
      } catch {}
    }
    req.originalUrl = req.url;
    req.query = parseQuery(req.url);
    router.handle(req, res, (err) => finalHandler(req, res, err));
  };
  for (const method of ['use', 'get', 'post', 'put', 'patch', 'delete']) {
    app[method] = (...args) => {
      router[method](...args);
      return app;
    };
  }
  app.router = router;
  app.listen = (...args) => http.createServer(app).listen(...args);
  return app;
}

module.exports = { createApp, Router, json, raw, serveStatic };
