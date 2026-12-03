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

function hashFile(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

// Speed: a file whose path, size and modified time haven't changed keeps its hash between scans, so asking
// again (or answering a question) doesn't re-read every large file. Any change to the file means a new key.
const hashCache = new Map();
const cacheKey = (f) => `${f.path}|${f.size}|${f.modified}`;
function cachedHash(f, fn, prefix) {
  const key = `${prefix}|${cacheKey(f)}`;
  if (!hashCache.has(key)) hashCache.set(key, fn(f.path));
  return hashCache.get(key);
}

// The first 64 KB is enough to tell most same-size files apart without reading them whole.
function hashHead(file, bytes = 65536) {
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
        head = cachedHash(f, hashHead, 'head');
      } catch {
        continue;
      }
      if (!byHead.has(head)) byHead.set(head, []);
      byHead.get(head).push(f);
    }
    for (const f of [...byHead.values()].filter((g) => g.length > 1).flat()) {
      try {
        f.sha256 = cachedHash(f, hashFile, 'full');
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
