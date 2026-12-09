// Makes every fs call under one directory behave like a case-insensitive disk
// (APFS on macOS, NTFS on Windows): a path whose letter case differs from the
// stored name opens the stored file, and new names keep the case they were
// created with. Load it before server.js: makeCaseInsensitive(dir).
const fs = require('fs');
const path = require('path');

function makeCaseInsensitive(dir) {
  const root = path.resolve(dir);
  const readdir = fs.readdirSync.bind(fs);

  // Respell each existing segment as stored; the first missing one ends the walk.
  const fold = (p) => {
    if (typeof p !== 'string' || !path.isAbsolute(p)) return p;
    const abs = path.resolve(p);
    if (!abs.startsWith(root + path.sep)) return p;
    let cur = root;
    const parts = abs.slice(root.length + 1).split(path.sep);
    for (let i = 0; i < parts.length; i++) {
      let entries;
      try {
        entries = readdir(cur);
      } catch {
        return path.join(cur, ...parts.slice(i));
      }
      const name = entries.includes(parts[i]) ? parts[i] : entries.find((e) => e.toLowerCase() === parts[i].toLowerCase());
      if (name === undefined) return path.join(cur, ...parts.slice(i));
      cur = path.join(cur, name);
    }
    return cur;
  };

  const wrap = (obj, name) => {
    const fn = obj[name];
    if (typeof fn !== 'function' || /^[A-Z]/.test(name)) return;
    obj[name] = function (a, b, ...rest) {
      return fn.call(this, fold(a), fold(b), ...rest);
    };
  };
  for (const name of Object.keys(fs)) if (name !== 'promises') wrap(fs, name);
  for (const name of Object.keys(fs.promises)) wrap(fs.promises, name);
}

module.exports = { makeCaseInsensitive };
