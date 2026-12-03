// Walks a folder and collects file metadata, content hashes, and duplicate groups.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SKIP_DIRS = new Set(['node_modules', '.git', '.Trash', 'Library', '.cleanasaurus']);
const MAX_FILES = 5000;
const MAX_DEPTH = 6;

function walk(root) {
  const files = [];
  const dirs = [];
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length && files.length < MAX_FILES) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // .app bundles are treated as single files so they can be scanned and moved whole.
        if (entry.name.endsWith('.app')) {
          files.push(describe(full, root));
        } else if (!SKIP_DIRS.has(entry.name) && depth < MAX_DEPTH) {
          dirs.push(path.relative(root, full));
          stack.push({ dir: full, depth: depth + 1 });
        }
      } else if (entry.isFile()) {
        files.push(describe(full, root));
      }
    }
  }
  return { files: files.filter(Boolean), dirs, truncated: files.length >= MAX_FILES };
}

function describe(full, root) {
  try {
    const stat = fs.statSync(full);
    return {
      path: full,
      rel: path.relative(root, full),
      name: path.basename(full),
      ext: path.extname(full).toLowerCase(),
      size: stat.isDirectory() ? 0 : stat.size,
      modified: stat.mtime.toISOString(),
      isBundle: stat.isDirectory(),
    };
  } catch {
    return null;
  }
}

// Reads in 1 MiB steps, so files over 2 GiB hash too (readFileSync throws ERR_FS_FILE_TOO_LARGE on them).
function hashFile(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

const HEAD_BYTES = 65536;

// Speed: a file keeps its hashes between scans while its size and modified time are unchanged. Keyed by
// path only, so the cache holds one entry per file instead of growing with every change.
const hashCache = new Map();
function cachedHash(f, kind, fn) {
  let entry = hashCache.get(f.path);
  if (!entry || entry.size !== f.size || entry.mtime !== f.modified) {
    entry = { size: f.size, mtime: f.modified, value: {} };
    hashCache.set(f.path, entry);
  }
  if (!(kind in entry.value)) entry.value[kind] = fn(f.path);
  return entry.value[kind];
}

// The first 64 KB is enough to tell most same-size files apart without reading them whole.
function hashHead(file, bytes = HEAD_BYTES) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return crypto.createHash('sha256').update(buf.subarray(0, n)).digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

// Only files that share a size can be duplicates, so hash just those: first their first 64 KB, then the
// whole file only for those that still match. Duplicates are still decided by the full SHA-256.
function findDuplicates(files) {
  const bySize = new Map();
  for (const f of files) {
    if (f.isBundle || f.size === 0) continue;
    if (!bySize.has(f.size)) bySize.set(f.size, []);
    bySize.get(f.size).push(f);
  }
  const byHash = new Map();
  for (const group of bySize.values()) {
    if (group.length < 2) continue;
    const byHead = new Map();
    for (const f of group) {
      let head;
      try {
        head = cachedHash(f, 'head', hashHead);
      } catch {
        continue;
      }
      if (!byHead.has(head)) byHead.set(head, []);
      byHead.get(head).push(f);
    }
    for (const f of [...byHead.values()].filter((g) => g.length > 1).flat()) {
      try {
        // A file of 64 KB or less was read whole for its head hash, so that hash is already the full one.
        f.sha256 = f.size <= HEAD_BYTES ? cachedHash(f, 'head', hashHead) : cachedHash(f, 'full', hashFile);
      } catch {
        continue;
      }
      if (!byHash.has(f.sha256)) byHash.set(f.sha256, []);
      byHash.get(f.sha256).push(f);
    }
  }
  return [...byHash.values()]
    .filter((g) => g.length > 1)
    .map((g) => ({
      sha256: g[0].sha256,
      size: g[0].size,
      files: g.map((f) => f.path).sort((a, b) => a.length - b.length),
    }));
}

function scan(root) {
  const { files, dirs, truncated } = walk(root);
  const duplicates = findDuplicates(files);
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  return { root, files, dirs, duplicates, totalBytes, truncated, scannedAt: new Date().toISOString() };
}

module.exports = { scan, hashFile };
