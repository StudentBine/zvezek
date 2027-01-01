const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const { constants: fsConstants } = require('fs');
const { parseFile, importPlan, setDate, setStatus, editLine, completeTask, reopenTask, repeatOf, occurrences, isRealDate, addDays } = require('./parser');
const { rewriteImageLinks } = require('./links');

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const INBOX_FILE = process.env.INBOX_FILE || 'Inbox.md';
const APP_USER = process.env.APP_USER || 'admin';
const APP_PASSWORD = process.env.APP_PASSWORD || '';

const app = express();
app.use(express.json({ limit: '5mb' }));

// ---------- Optional password (HTTP basic auth) ----------
// Only turned on when APP_PASSWORD is set.
if (APP_PASSWORD) {
  app.use((req, res, next) => {
    const header = req.headers.authorization || '';
    const encoded = header.split(' ')[1] || '';
    const [user, pass] = Buffer.from(encoded, 'base64').toString().split(':');
    if (user === APP_USER && pass === APP_PASSWORD) {
      return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="Zvezek"');
    res.status(401).send('Login required');
  });
}

// ---------- Static files ----------
app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor/easymde', express.static(path.join(__dirname, 'node_modules/easymde/dist')));
app.use('/vendor/fullcalendar', express.static(path.join(__dirname, 'node_modules/fullcalendar')));
app.use('/vendor/font-awesome', express.static(path.join(__dirname, 'node_modules/font-awesome')));
app.use('/vendor/mermaid', express.static(path.join(__dirname, 'node_modules/mermaid/dist')));
app.use('/vendor/fonts/bricolage', express.static(path.join(__dirname, 'node_modules/@fontsource/bricolage-grotesque')));
app.use('/vendor/fonts/literata', express.static(path.join(__dirname, 'node_modules/@fontsource/literata')));

// ---------- Other files (images in notes) ----------
// /files/School/pic.png is DATA_DIR/School/pic.png. Notes (.md), hidden files and
// anything outside DATA_DIR are not served.
app.get('/files/*filePath', (req, res) => {
  const parts = req.params.filePath;
  try {
    if (parts.some((part) => part === '' || part === '.' || part === '..' || part.startsWith('.'))) {
      throw new Error('Not allowed');
    }
    const rel = parts.join('/');
    if (rel.toLowerCase().endsWith('.md')) throw new Error('Not allowed');
    const full = safeFile(rel);
    // "sandbox" stops scripts in an SVG or HTML file from running if someone opens it directly.
    // It is not set for other files, because it would stop the browser from showing PDFs.
    if (/\.(svgz?|html?|xhtml|xml)$/i.test(rel)) res.set('Content-Security-Policy', 'sandbox');
    res.set('X-Content-Type-Options', 'nosniff');
    res.sendFile(full, { dotfiles: 'deny' }, (err) => {
      if (err && !res.headersSent) res.status(404).send('Not found');
    });
  } catch (err) {
    res.status(404).send('Not found');
  }
});

// ---------- Helpers ----------

// Turns a relative path into a full path and makes sure it stays inside DATA_DIR
function safeFile(relPath) {
  if (!relPath || typeof relPath !== 'string' || relPath.includes('\0')) {
    throw new Error('Missing path');
  }
  const full = path.resolve(DATA_DIR, relPath);
  if (!full.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Path is outside the notes folder');
  }
  return full;
}

// Same for notes: "School/RIRS" becomes ".../School/RIRS.md"
function safePath(relPath) {
  if (!relPath || typeof relPath !== 'string') {
    throw new Error('Missing path');
  }
  if (!relPath.endsWith('.md')) {
    relPath = relPath + '.md';
  }
  return safeFile(relPath);
}

// Lists every .md file in DATA_DIR (including subfolders)
async function listNotes(dir = DATA_DIR) {
  let result = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue; // skip hidden files like .git
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result = result.concat(await listNotes(full));
    } else if (entry.name.endsWith('.md')) {
      const stat = await fs.stat(full);
      result.push({
        path: path.relative(DATA_DIR, full).split(path.sep).join('/'),
        modified: stat.mtimeMs,
        size: stat.size,
      });
    }
  }
  return result;
}

// What kind of file is this? Used for the icon in the sidebar.
function kindOf(name) {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.md') return 'note';
  if (ext === '.pdf') return 'pdf';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.avif', '.ico'].includes(ext)) return 'image';
  if (['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.bz2', '.xz'].includes(ext)) return 'archive';
  return 'other';
}

// Lists every file in DATA_DIR (notes and all other files), skipping hidden ones.
// Symlinks to other files are skipped, so nothing outside DATA_DIR is listed.
async function listAllFiles(dir = DATA_DIR) {
  let result = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result = result.concat(await listAllFiles(full));
    } else if (entry.name.endsWith('.md') || entry.isFile()) {
      const stat = await fs.stat(full);
      result.push({ path: relPath(full), modified: stat.mtimeMs, size: stat.size, kind: kindOf(entry.name) });
    }
  }
  return result;
}

// A path for any file: notes get ".md" handled like before, other files must not be hidden
function entryPath(rel) {
  if (typeof rel === 'string' && rel.endsWith('.md')) return safePath(rel);
  if (typeof rel === 'string' && rel.split('/').some((part) => part === '..' || part.startsWith('.'))) {
    throw new Error('Path is not allowed');
  }
  return safeFile(rel);
}

async function writeNote(full, content) {
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

function relPath(full) {
  return path.relative(DATA_DIR, full).split(path.sep).join('/');
}

function conflictError(rel) {
  const what = rel.endsWith('.md') ? 'A note named "' + rel.replace(/\.md$/, '') + '"' : 'A file named "' + rel + '"';
  const err = new Error(what + ' already exists');
  err.status = 409;
  return err;
}

// Moves or renames one note. Never overwrites an existing note.
// When the folder changes, relative image links inside the note are rewritten so they
// still point at the same files (the image files are not moved).
async function moveNote(fromRel, toRel) {
  const from = safePath(fromRel);
  const to = safePath(toRel);
  if (from === to) return;

  const fromInfo = await fs.stat(from);                       // missing note: ENOENT -> 404
  const toInfo = await fs.stat(to).catch(() => null);

  if (toInfo) {
    // On a case-insensitive file system "rirs.md" and "RIRS.md" are the same file.
    // Then this is only a change of letters, not a conflict.
    const sameFile = toInfo.ino === fromInfo.ino && toInfo.dev === fromInfo.dev;
    if (!sameFile) throw conflictError(relPath(to));
    // A direct rename does nothing there (same file), so go through a temporary hidden name
    const temp = path.join(path.dirname(from), '.zvezek-rename-' + Date.now());
    await fs.rename(from, temp);
    await fs.rename(temp, to).catch(async (err) => {
      await fs.rename(temp, from).catch(() => {});             // put it back
      throw err;
    });
    await fs.unlink(temp).catch(() => {});                       // only exists if the second rename did nothing
    return;
  }

  const content = await fs.readFile(from, 'utf8');
  const fixed = rewriteImageLinks(content, path.posix.dirname(relPath(from)).replace(/^\.$/, ''), path.posix.dirname(relPath(to)).replace(/^\.$/, ''));
  await fs.mkdir(path.dirname(to), { recursive: true });
  // flag "wx" fails if the file appeared in the meantime, so nothing is ever overwritten
  await fs.writeFile(to, fixed, { encoding: 'utf8', flag: 'wx' }).catch((err) => {
    if (err.code === 'EEXIST') throw conflictError(relPath(to));
    throw err;
  });
  await fs.unlink(from);
}

// Moves any other file (pdf, image, zip ...). Never overwrites. Nothing inside is changed.
async function moveFile(fromRel, toRel) {
  const from = entryPath(fromRel);
  const to = entryPath(toRel);
  if (from === to) return;
  await fs.stat(from);
  await fs.mkdir(path.dirname(to), { recursive: true });
  // COPYFILE_EXCL fails instead of overwriting an existing file
  await fs.copyFile(from, to, fsConstants.COPYFILE_EXCL).catch((err) => {
    if (err.code === 'EEXIST') throw conflictError(relPath(to));
    throw err;
  });
  await fs.unlink(from);
}

// Wraps a route so errors become a JSON response instead of crashing
function handle(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      const status = err.status || (err.code === 'ENOENT' ? 404 : 400);
      res.status(status).json({ error: err.code === 'ENOENT' ? 'Note not found' : err.message });
    }
  };
}

// ---------- Notes API ----------

// Folders with no files directly in them (empty ones, or only holding other folders), so they show in
// the sidebar too. Folders that have files show up through those files.
async function listEmptyFolders(dir = DATA_DIR) {
  let result = [];
  const names = (await fs.readdir(dir, { withFileTypes: true })).filter((e) => !e.name.startsWith('.'));
  if (dir !== DATA_DIR && !names.some((e) => !e.isDirectory())) result.push({ path: relPath(dir), kind: 'folder' });
  for (const entry of names) {
    if (entry.isDirectory()) result = result.concat(await listEmptyFolders(path.join(dir, entry.name)));
  }
  return result;
}

app.get('/api/notes', handle(async (req, res) => {
  const notes = (await listAllFiles()).concat(await listEmptyFolders());
  notes.sort((a, b) => a.path.localeCompare(b.path));
  res.json(notes);
}));

// "modified" lets the page tell whether a local draft is newer than the saved note
app.get('/api/note', handle(async (req, res) => {
  const full = safePath(req.query.path);
  const content = await fs.readFile(full, 'utf8');
  res.json({ path: req.query.path, content: content, modified: (await fs.stat(full)).mtimeMs });
}));

// Create a new note (fails if it already exists)
app.post('/api/note', handle(async (req, res) => {
  const full = safePath(req.body.path);
  const exists = await fs.stat(full).then(() => true).catch(() => false);
  if (exists) {
    return res.status(409).json({ error: 'A note with that name already exists' });
  }
  await writeNote(full, req.body.content || '');
  res.json({ ok: true });
}));

// Save a note
app.put('/api/note', handle(async (req, res) => {
  await writeNote(safePath(req.query.path), req.body.content || '');
  res.json({ ok: true });
}));

app.delete('/api/note', handle(async (req, res) => {
  const full = safePath(req.query.path);
  await fs.unlink(full);
  await remapSettingsPaths(relPath(full), null);
  res.json({ ok: true });
}));

app.post('/api/rename', handle(async (req, res) => {
  await moveNote(req.body.from, req.body.to);
  await remapSettingsPaths(relPath(safePath(req.body.from)), relPath(safePath(req.body.to)));
  res.json({ ok: true });
}));

// Move several notes into one folder ("" = top level).
// Never overwrites: a note whose name already exists there is reported in "failed".
app.post('/api/notes/move', handle(async (req, res) => {
  const paths = req.body.paths;
  const folder = (req.body.folder || '').trim().replace(/^\/+|\/+$/g, '');
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('No notes selected');
  if (typeof req.body.folder !== 'string' && req.body.folder !== undefined) throw new Error('Folder must be text');
  if (folder.split('/').some((part) => part === '..' || part.startsWith('.'))) throw new Error('Invalid folder name');

  const moved = [];
  const failed = [];
  for (const rel of paths) {
    try {
      const from = entryPath(rel);
      const to = entryPath(folder ? folder + '/' + path.basename(from) : path.basename(from));
      if (from === to) throw new Error('already in that folder');
      if (from.endsWith('.md')) await moveNote(relPath(from), relPath(to));
      else await moveFile(relPath(from), relPath(to));
      await remapSettingsPaths(relPath(from), relPath(to));
      moved.push({ from: relPath(from), to: relPath(to) });
    } catch (err) {
      failed.push({ path: String(rel), error: err.code === 'ENOENT' ? 'not found' : err.message });
    }
  }
  res.json({ moved: moved, failed: failed });
}));

// Delete several notes at once
app.post('/api/notes/delete', handle(async (req, res) => {
  const paths = req.body.paths;
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('No notes selected');

  const deleted = [];
  const failed = [];
  for (const rel of paths) {
    try {
      const full = entryPath(rel);
      await fs.unlink(full);
      await remapSettingsPaths(relPath(full), null);
      deleted.push(relPath(full));
    } catch (err) {
      failed.push({ path: String(rel), error: err.code === 'ENOENT' ? 'not found' : err.message });
    }
  }
  res.json({ deleted: deleted, failed: failed });
}));

// ---------- Folders ----------

// "School/2026" -> full path. No hidden parts, nothing outside DATA_DIR.
function safeDir(rel) {
  if (typeof rel !== 'string') throw new Error('Missing folder name');
  rel = rel.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!rel || rel.split('/').some((part) => part === '' || part === '.' || part === '..' || part.startsWith('.'))) {
    throw new Error('Invalid folder name');
  }
  return safeFile(rel);
}

async function exists(full) {
  return fs.stat(full).then(() => true).catch(() => false);
}

// Counts the files inside a folder (and its subfolders)
async function countFiles(dir) {
  let total = 0;
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    total += entry.isDirectory() ? await countFiles(path.join(dir, entry.name)) : 1;
  }
  return total;
}

// All .md files below a folder, as relative paths
async function notesBelow(dir) {
  return (await listNotes(dir)).map((n) => n.path);
}

// Create a folder (empty ones too). Never replaces an existing folder or file.
app.post('/api/folders', handle(async (req, res) => {
  const full = safeDir(req.body.path);
  if (await exists(full)) throw conflictFolder(relPath(full));
  await fs.mkdir(full, { recursive: true });
  res.json({ path: relPath(full) });
}));

function conflictFolder(rel) {
  const err = new Error('"' + rel + '" already exists');
  err.status = 409;
  return err;
}

// Rename a folder, or move it into another folder ("to" is the new full path).
// Relative image links of the notes inside are fixed where the folder depth changes.
app.post('/api/folders/rename', handle(async (req, res) => {
  const from = safeDir(req.body.from);
  const to = safeDir(req.body.to);
  if (from === to) return res.json({ from: relPath(from), to: relPath(to) });
  if (to.startsWith(from + path.sep)) throw new Error('A folder cannot go inside itself');
  if (!(await fs.stat(from)).isDirectory()) throw new Error('Not a folder');
  if (await exists(to)) throw conflictFolder(relPath(to));

  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.rename(from, to);

  const moved = { from: relPath(from), to: relPath(to) };
  for (const rel of await notesBelow(to)) {
    const full = safeFile(rel);
    const oldDir = path.posix.dirname(moved.from + rel.slice(moved.to.length));
    const newDir = path.posix.dirname(rel);
    const content = await fs.readFile(full, 'utf8');
    const fixed = rewriteImageLinks(content, oldDir, newDir, moved);
    if (fixed !== content) await fs.writeFile(full, fixed, 'utf8');
  }
  await remapSettingsPaths(moved.from, moved.to);
  res.json(moved);
}));

// Delete a folder. A folder with files in it needs "force": true (the page asks first).
app.delete('/api/folders', handle(async (req, res) => {
  const full = safeDir(req.body.path);
  if (!(await fs.stat(full)).isDirectory()) throw new Error('Not a folder');
  const count = await countFiles(full);
  if (count > 0 && !req.body.force) {
    return res.status(409).json({ error: 'The folder has ' + count + ' file' + (count === 1 ? '' : 's') + ' in it', count: count });
  }
  await fs.rm(full, { recursive: true });
  await remapSettingsPaths(relPath(full), null);
  res.json({ ok: true, deleted: count });
}));

app.get('/api/search', handle(async (req, res) => {
  const q = (req.query.q || '').toLowerCase();
  const results = [];
  if (q.length < 2) return res.json(results);

  for (const note of await listNotes()) {
    const content = await fs.readFile(safePath(note.path), 'utf8');
    const index = content.toLowerCase().indexOf(q);
    if (index !== -1 || note.path.toLowerCase().includes(q)) {
      const start = Math.max(0, index - 40);
      results.push({
        path: note.path,
        kind: 'note',
        snippet: index === -1 ? '' : content.slice(start, index + q.length + 60).replace(/\n/g, ' '),
      });
    }
  }

  // Other files (pdf, zip, images ...) match on their name only
  for (const file of await listAllFiles()) {
    if (file.kind !== 'note' && file.path.toLowerCase().includes(q)) {
      results.push({ path: file.path, kind: file.kind, snippet: '', size: file.size });
    }
  }
  res.json(results);
}));

// ---------- Settings ----------
// Kept in DATA_DIR/.zvezek/settings.json (a hidden folder, so it is not listed as a note),
// which means they are the same on every device that opens this notes folder.

const SETTINGS_FILE = path.join(DATA_DIR, '.zvezek', 'settings.json');
// Muted colours for categories and folders (see style.css). Older notes folders may still have the
// first names of this list in settings.json, so they are renamed to the nearest new colour.
const PALETTE = ['dusk', 'sage', 'clay', 'heather', 'ash', 'sand', 'teal', 'rose'];
const OLD_COLOURS = { pine: 'teal', moss: 'sage', lake: 'dusk', indigo: 'ash', plum: 'heather', berry: 'rose', rust: 'clay', slate: 'sand' };
const TAG_NAME = /^\p{L}[\p{L}\p{N}_-]*$/u;

// What each setting must look like. Anything else in the file is ignored.
const SETTING_CHECKS = {
  showInbox: (v) => typeof v === 'boolean',
  livePreview: (v) => typeof v === 'boolean',
  wideEditor: (v) => typeof v === 'boolean',
  showHidden: (v) => typeof v === 'boolean',
  maxFileMB: (v) => Number.isInteger(v) && v >= 1 && v <= 1000,
  categories: (v) => Array.isArray(v) && v.length <= 30
    && v.every((c) => c && typeof c.name === 'string' && c.name.length <= 30 && TAG_NAME.test(c.name) && PALETTE.includes(c.color))
    && new Set(v.map((c) => c.name.toLowerCase())).size === v.length,
  hidden: (v) => Array.isArray(v) && v.length <= 2000 && v.every((p) => typeof p === 'string' && p.length > 0 && p.length <= 300),
  folderColors: (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= 2000
    && Object.entries(v).every(([k, c]) => k.length <= 300 && PALETTE.includes(c)),
};
const DEFAULT_SETTINGS = { showInbox: true, livePreview: true, wideEditor: false, showHidden: false, maxFileMB: 25, categories: [], hidden: [], folderColors: {} };

function cleanSetting(key, value) {
  return key === 'categories' ? value.map((c) => ({ name: c.name, color: c.color })) : value;
}

// Old colour names in a settings file become the new ones
function migrateColours(saved) {
  if (Array.isArray(saved.categories)) {
    saved.categories = saved.categories.map((c) => (c && OLD_COLOURS[c.color] ? { ...c, color: OLD_COLOURS[c.color] } : c));
  }
  if (saved.folderColors && typeof saved.folderColors === 'object') {
    for (const key of Object.keys(saved.folderColors)) {
      if (OLD_COLOURS[saved.folderColors[key]]) saved.folderColors[key] = OLD_COLOURS[saved.folderColors[key]];
    }
  }
  return saved;
}

async function readSettings() {
  let saved = {};
  try { saved = migrateColours(JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8'))); } catch (err) { /* no file yet, or not valid JSON */ }
  const settings = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    settings[key] = SETTING_CHECKS[key](saved[key]) ? cleanSetting(key, saved[key]) : DEFAULT_SETTINGS[key];
  }
  return settings;
}

async function writeSettings(settings) {
  await fs.mkdir(path.dirname(SETTINGS_FILE), { recursive: true });
  await fs.writeFile(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n');
}

// A note or folder moved (to = its new path) or was deleted (to = null): hidden items and
// folder colours follow it. Works for a folder too: everything below it moves along.
async function remapSettingsPaths(from, to) {
  const settings = await readSettings();
  let changed = false;
  const remap = (p) => {
    if (p !== from && !p.startsWith(from + '/')) return p;
    changed = true;
    return to === null ? null : to + p.slice(from.length);
  };
  settings.hidden = settings.hidden.map(remap).filter((p) => p !== null);
  const colours = {};
  for (const [p, colour] of Object.entries(settings.folderColors)) {
    const moved = remap(p);
    if (moved !== null) colours[moved] = colour;
  }
  settings.folderColors = colours;
  if (changed) await writeSettings(settings);
}

// "inbox" is the name of the inbox note, so the page knows which note to hide
app.get('/api/settings', handle(async (req, res) => {
  res.json({ ...(await readSettings()), inbox: INBOX_FILE, palette: PALETTE });
}));

app.put('/api/settings', handle(async (req, res) => {
  const settings = await readSettings();
  const body = req.body || {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (body[key] === undefined) continue;
    if (!SETTING_CHECKS[key](body[key])) throw new Error('Setting "' + key + '" is not valid');
    settings[key] = cleanSetting(key, body[key]);
  }
  await writeSettings(settings);
  res.json({ ...settings, inbox: INBOX_FILE, palette: PALETTE });
}));

// ---------- Tasks & events API ----------

// With ?from=YYYY-MM-DD&to=YYYY-MM-DD, repeating items also get "occurrences": the other dates
// of the series inside that range. Events: all of them. Open tasks: only the next 3.
// Parsed tasks per note, kept until the note's time or size changes (a note edited outside Zvezek changes its time too)
let itemCache = new Map();   // path -> { modified, size, items }

app.get('/api/items', handle(async (req, res) => {
  const items = [];
  const fresh = new Map();
  for (const note of await listNotes()) {
    let cached = itemCache.get(note.path);
    if (!cached || cached.modified !== note.modified || cached.size !== note.size) {
      const content = await fs.readFile(safePath(note.path), 'utf8');
      cached = { modified: note.modified, size: note.size, items: parseFile(note.path, content) };
    }
    fresh.set(note.path, cached);                        // deleted notes drop out of the cache here
    for (const item of cached.items) items.push({ ...item });   // a copy: occurrences are added below
  }
  itemCache = fresh;

  const { from, to } = req.query;
  if (from !== undefined || to !== undefined) {
    if (!isRealDate(from) || !isRealDate(to)) throw new Error('from and to must be dates (YYYY-MM-DD)');
    for (const item of items) {
      if (!item.repeat || (item.type === 'task' && item.done)) continue;
      const info = repeatOf(item.raw);
      if (!info) continue;
      let dates;
      if (item.type === 'event') {
        dates = occurrences(info.rule, info.date, from, to);
      } else {
        dates = occurrences(info.rule, info.date, addDays(info.date, 1), '9999-12-31', 3)
          .filter((date) => date >= from && date <= to);
      }
      item.occurrences = dates.filter((date) => date !== info.date);
    }
  }
  res.json(items);
}));

// Repeat choices of the Add dialog, in Obsidian Tasks wording
const REPEAT_CHOICES = {
  daily: 'every day',
  weekly: 'every week',
  monthly: 'every month',
  yearly: 'every year',
  weekdays: 'every weekday',
};

// Quick add: appends a task or event to the inbox note
app.post('/api/items', handle(async (req, res) => {
  const text = (req.body.text || '').trim();
  if (!text) throw new Error('Write what the task is first');

  let line = req.body.type === 'event' ? '- ' + text : '- [ ] ' + text;

  const category = req.body.category || '';
  if (category) {
    if (!TAG_NAME.test(category)) throw new Error('Category can only have letters, numbers, - and _');
    line += ' #' + category;
  }

  // Repeat: the rule goes before the date ("... repeat: every week due:2026-11-09")
  const repeat = req.body.repeat || 'none';
  if (repeat !== 'none') {
    if (!REPEAT_CHOICES[repeat]) throw new Error('Unknown repeat option');
    if (!req.body.date) throw new Error('Pick a date for a repeating item');
    line += ' repeat: ' + REPEAT_CHOICES[repeat];
    // How it ends: never, on a date ("until"), or after some times ("count")
    if (req.body.ends === 'date') {
      if (!isRealDate(req.body.until)) throw new Error('Pick the date the repeat ends on');
      line += ' until ' + req.body.until;
    } else if (req.body.ends === 'count') {
      const count = Number(req.body.count);
      if (!Number.isInteger(count) || count < 1 || count > 999) throw new Error('Repeat count must be a number from 1 to 999');
      line += ' count ' + count;
    }
  }
  if (req.body.date) {
    line = setDate(line, req.body.date, req.body.time || null);
  }

  const full = safePath(INBOX_FILE);
  let content = await fs.readFile(full, 'utf8').catch(() => '# Inbox\n');
  if (!content.endsWith('\n')) content += '\n';
  await writeNote(full, content + line + '\n');
  res.json({ ok: true });
}));

// Plan import: tasks with a due: date go into Plan.md, replacing the dates that are in the pasted text
const PLAN_FILE = 'Plan.md';
app.post('/api/plan/import', handle(async (req, res) => {
  const full = safePath(PLAN_FILE);
  const existing = await fs.readFile(full, 'utf8').catch(() => '');
  const result = importPlan(existing, String(req.body.text || ''), new Date().toISOString().slice(0, 10));
  if (req.body.preview) return res.json({ days: result.days, imported: result.imported, skipped: result.skipped });   // nothing is written
  if (!result.imported) throw new Error('No tasks found. Lines must look like "- [ ] Title due:2026-12-13 09:00 end:10:00".');
  await writeNote(full, result.content);
  res.json({ ok: true, dates: result.dates, imported: result.imported, skipped: result.skipped });
}));

// Update one task/event line: tick it off, or move it to another date
app.patch('/api/items', handle(async (req, res) => {
  const full = safePath(req.body.path);
  const lines = (await fs.readFile(full, 'utf8')).split('\n');
  let line = lines[req.body.line];

  // Safety check: the file may have been edited since the page loaded
  if (line !== req.body.raw) {
    return res.status(409).json({ error: 'This note changed in the meantime. Reload and try again.' });
  }

  // Edited fields from the popover (title, category, repeat, date, time)
  if (req.body.edit) {
    const isEvent = !/^\s*(?:[-*]|\d+[.)]) \[[ xX]\] /.test(line);
    if (isEvent && req.body.edit.date === '') throw new Error('An event needs a date');
    line = editLine(line, req.body.edit);
  }

  // The ticked line, and for a repeating task also a new open line above it (see parser.js)
  let newLines = [line];
  if (typeof req.body.done === 'boolean') {
    const item = parseFile(req.body.path, line)[0];
    if (req.body.done && item && item.type === 'task' && !item.done) {
      const today = isRealDate(req.body.today) ? req.body.today : new Date().toISOString().slice(0, 10);
      newLines = completeTask(line, today);
    } else if (!req.body.done) {
      newLines = [reopenTask(line)];
    }
  }
  // Board column: a ticked task has none, otherwise 'doing' or 'todo'
  const status = req.body.done === true ? 'todo' : req.body.status;
  if (status !== undefined) {
    if (status !== 'todo' && status !== 'doing') throw new Error('Unknown status');
    newLines = newLines.map((l) => setStatus(l, status));
  }
  if (req.body.date) {
    const last = newLines.length - 1;
    newLines[last] = setDate(newLines[last], req.body.date, req.body.time || null);
  }

  lines.splice(req.body.line, 1, ...newLines);
  await writeNote(full, lines.join('\n'));
  res.json({ ok: true, raw: newLines[newLines.length - 1], inserted: newLines.length - 1 });
}));

// Delete several task lines at once: [{ path, line, raw }]. Every line is checked first and nothing is
// deleted if one of the notes changed. Lines go from the bottom up so the numbers stay right.
app.post('/api/items/delete', handle(async (req, res) => {
  const wanted = req.body.items;
  if (!Array.isArray(wanted) || !wanted.length || wanted.length > 500) throw new Error('Nothing to delete');
  const byFile = new Map();
  for (const it of wanted) {
    if (!byFile.has(it.path)) byFile.set(it.path, []);
    byFile.get(it.path).push(it);
  }
  const files = [];
  for (const [file, list] of byFile) {
    const lines = (await fs.readFile(safePath(file), 'utf8')).split('\n');
    if (list.some((it) => lines[it.line] !== it.raw)) {
      return res.status(409).json({ error: 'A note changed in the meantime. Nothing was deleted, reload and try again.' });
    }
    const drop = new Set(list.map((it) => it.line));
    files.push([file, lines.filter((_, i) => !drop.has(i))]);
  }
  for (const [file, lines] of files) await writeNote(safePath(file), lines.join('\n'));
  res.json({ ok: true, deleted: wanted.length });
}));

// Delete one task/event line (same "has the note changed?" check as PATCH)
app.delete('/api/items', handle(async (req, res) => {
  const full = safePath(req.body.path);
  const lines = (await fs.readFile(full, 'utf8')).split('\n');
  if (lines[req.body.line] !== req.body.raw) {
    return res.status(409).json({ error: 'This note changed in the meantime. Reload and try again.' });
  }
  lines.splice(req.body.line, 1);
  await writeNote(full, lines.join('\n'));
  res.json({ ok: true });
}));

// ---------- Start ----------

async function start() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const notes = await listNotes();
  if (notes.length === 0) {
    // First run: create a welcome note that shows the syntax
    await writeNote(safePath('Welcome.md'), [
      '# Welcome to Zvezek',
      '',
      'Notes are plain markdown files. Link to other notes with [[Inbox]].',
      '',
      '## Tasks',
      '- [ ] A task with a due date due:' + new Date().toISOString().slice(0, 10),
      '- [ ] A task without a date',
      '- [x] A finished task',
      '',
      '## Events',
      '- Something happening at a time due:' + new Date().toISOString().slice(0, 10) + ' 18:00',
      '',
    ].join('\n'));
  }
  app.listen(PORT, () => {
    console.log('Zvezek running on port ' + PORT + ', notes in ' + DATA_DIR);
  });
}

start();
