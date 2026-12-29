'use strict';

// The pictures of field visits (docs/encryption.md, section 4d). They can show people, and can
// contain a position, so they are on disk only encrypted, with the PII keys:
//
//   <photo ID>.enc     in config.fieldVisitPhotosDir. Format: lib/pii-crypto.js encryptBytes(),
//                      bound to the photo ID, so files that change places don't decrypt.
//
// Before this, uploads were saved readable, under a name of their own (the row's filepath).
// scripts/encrypt-existing-pii.js, verify-pii-copies.js and remove-readable-pii.js convert
// them; the server refuses to start until then (lib/pii-key-check.js). A readable file that
// belongs to no row any more (its visit was deleted) is encrypted too, with its whole file
// name as its ID: "abc.jpg" becomes "abc.jpg.enc".
//
// A file is written under a temporary name, already encrypted, and then renamed: a
// "<...>.enc" file is always complete. Results hold counts and IDs only.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PiiCryptoError, fileKeyIdOf, FILE_START_MAX } = require('./pii-crypto');

const CONTEXT = 'field_visit_photos.file';
const SUFFIX = '.enc';
const TEMPORARY = /\.enc\.[0-9a-f]{12}\.tmp$/;
const TEMPORARY_MAX_AGE_MS = 60 * 60 * 1000;
const NOT_PHOTOS = /^(?:\..*|thumbs\.db|desktop\.ini)$/i;   // made by the system
const MAX_IDS = 100;
const fsp = fs.promises;
const folder = () => require('../config').fieldVisitPhotosDir;

// kind: missing | unreadable. reason: for the log.
class PhotoFileError extends Error {
  constructor(kind, reason) {
    super(kind === 'missing' ? 'Photo file missing' : "This photo can't be read: its file is damaged, or its key is not available");
    this.name = 'PhotoFileError';
    this.kind = kind;
    this.reason = reason;
  }
}

// IDs come from the database or the folder, but never lead out of the folder.
function fileOf(dir, id) {
  if (typeof id !== 'string' || !id || /[/\\\0]/.test(id)) throw new Error('not a photo ID');
  return path.join(dir, id + SUFFIX);
}

// On Windows a file that is being read, or checked by a virus scanner, can't be replaced for a moment.
async function rename(from, to) {
  for (let i = 0; ; i++) {
    try { return await fsp.rename(from, to); } catch (e) {
      if (i >= 9 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 20 * (i + 1)));
    }
  }
}

async function writeFile(file, data) {
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const h = await fsp.open(tmp, 'wx', 0o600);
    try {
      await h.writeFile(data);
      // A script run as root must not lock the server out of its own files.
      if (process.getuid && process.getuid() === 0) {
        const { uid, gid } = await fsp.stat(path.dirname(file));
        await h.chown(uid, gid);
      }
      await h.sync();
    } finally { await h.close(); }
    await rename(tmp, file);
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {});
    throw e;
  }
  // Also the new name, where the system can do that.
  const d = await fsp.open(path.dirname(file), 'r').catch(() => null);
  if (d) { await d.sync().catch(() => {}); await d.close(); }
}

// bytes: the picture, a Buffer.
const savePhoto = async (pii, id, bytes, dir = folder()) => writeFile(fileOf(dir, id), pii.encryptBytes(bytes, CONTEXT, id));

const deletePhoto = async (id, dir = folder()) => fsp.unlink(fileOf(dir, id)).catch((e) => { if (e.code !== 'ENOENT') throw e; });

// The picture, or a PhotoFileError.
async function readPhoto(pii, id, dir = folder()) {
  let stored;
  try { stored = await fsp.readFile(fileOf(dir, id)); } catch (e) {
    if (e.code === 'ENOENT') throw new PhotoFileError('missing', e.code);
    throw e;
  }
  try { return pii.decryptBytes(stored, CONTEXT, id); } catch (e) {
    if (!(e instanceof PiiCryptoError)) throw e;
    throw new PhotoFileError('unreadable', e.code);
  }
}

// ---- for the scripts and the check at startup --------------------------------

// { encrypted: [IDs], readable: [file names], temporary: [file names] }
async function listFiles(dir = folder()) {
  const out = { encrypted: [], readable: [], temporary: [] };
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) {
    if (e.code === 'ENOENT') return out;
    throw e;
  }
  for (const { name } of entries.filter((e) => e.isFile() && !NOT_PHOTOS.test(e.name)).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (TEMPORARY.test(name)) out.temporary.push(name);
    else if (name.endsWith(SUFFIX)) out.encrypted.push(name.slice(0, -SUFFIX.length));
    else out.readable.push(name);
  }
  return out;
}

// { ids, of(file name) }: every photo in the database, and the IDs a readable file belongs to.
async function photoRows(db) {
  const there = await db.prepare("SELECT 1 AS hit FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'field_visit_photos'").get();
  const rows = there ? await db.prepare('SELECT id, filepath FROM field_visit_photos ORDER BY id').all() : [];
  const byFile = new Map();
  for (const { id, filepath } of rows) {
    const name = path.basename(filepath);
    byFile.set(name, [...(byFile.get(name) || []), id]);
  }
  return { rows, of: (name) => byFile.get(name) || [name] };
}

// What is wrong with an encrypted file: missing | unreadable | different (from `readable`) | null.
async function problemOf(pii, dir, id, readable) {
  try {
    const bytes = await readPhoto(pii, id, dir);
    return readable && !readable.equals(bytes) ? 'different' : null;
  } catch (e) {
    if (e instanceof PhotoFileError) return e.kind;
    throw e;
  }
}

// What a stopped server left behind. Encrypted, but useless.
async function removeTemporary(dir = folder()) {
  for (const name of (await listFiles(dir)).temporary) {
    const file = path.join(dir, name);
    const { mtimeMs } = await fsp.stat(file).catch(() => ({ mtimeMs: Date.now() }));
    if (Date.now() - mtimeMs > TEMPORARY_MAX_AGE_MS) await fsp.unlink(file).catch(() => {});
  }
}

// Makes the encrypted files of the readable ones, where they are missing or wrong. The
// readable ones stay. apply: false only counts. stopped(): checked before every file.
async function encryptPhotos(db, pii, { dir = folder(), apply = false, stopped = () => false, onProgress = () => {} } = {}) {
  const result = { files: 0, toWrite: 0, written: 0, stopped: false };
  const rows = await photoRows(db);
  if (apply) await removeTemporary(dir);
  for (const name of (await listFiles(dir)).readable) {
    if (stopped()) return { ...result, stopped: true };
    const bytes = await fsp.readFile(path.join(dir, name));
    let wrong = false;
    for (const id of rows.of(name)) {
      if (!await problemOf(pii, dir, id, bytes)) continue;
      wrong = true;
      if (apply) await savePhoto(pii, id, bytes, dir);
    }
    result.files++;
    if (wrong) { result.toWrite++; if (apply) result.written++; }
    onProgress('photo files', result.files, 'file(s)');
  }
  return result;
}

// Decrypts every file, and compares it with the readable one if that is still there.
// problems: { kind: [IDs] }, at most MAX_IDS each; counts: the full numbers.
// lost: IDs of the photos in the database that have no file at all (lostCount: all of them).
async function verifyPhotos(db, pii, { dir = folder(), onProgress = () => {} } = {}) {
  const { encrypted, readable } = await listFiles(dir);
  const rows = await photoRows(db);
  const from = new Map(encrypted.map((id) => [id, null]));
  for (const name of readable) for (const id of rows.of(name)) from.set(id, name);
  const lost = rows.rows.filter(({ id }) => !from.has(id)).map(({ id }) => id);
  const result = { files: 0, readable: readable.length, bad: 0, problems: {}, counts: {}, lost: lost.slice(0, MAX_IDS), lostCount: lost.length };
  for (const [id, name] of from) {
    const kind = await problemOf(pii, dir, id, name && await fsp.readFile(path.join(dir, name)));
    result.files++;
    if (kind) {
      const ids = result.problems[kind] ||= [];
      if (ids.length < MAX_IDS) ids.push(id);
      result.counts[kind] = (result.counts[kind] || 0) + 1;
      result.bad++;
    }
    onProgress('photo files', result.files, 'file(s)');
  }
  return result;
}

// Deletes the readable files. Each one is compared with its encrypted file once more, directly
// before. Returns { removed, bad: [IDs], stopped }. It stops at the first one that is wrong.
async function removeReadablePhotos(db, pii, { dir = folder(), stopped = () => false, onProgress = () => {} } = {}) {
  const rows = await photoRows(db);
  let removed = 0;
  for (const name of (await listFiles(dir)).readable) {
    if (stopped()) return { removed, bad: [], stopped: true };
    const file = path.join(dir, name), bytes = await fsp.readFile(file);
    for (const id of rows.of(name)) if (await problemOf(pii, dir, id, bytes)) return { removed, bad: [id], stopped: false };
    await fsp.unlink(file);
    onProgress('photo files', ++removed, 'file(s)');
  }
  await removeTemporary(dir);
  return { removed, bad: [], stopped: false };
}

async function keyIdOfFile(dir, id) {
  const h = await fsp.open(fileOf(dir, id), 'r');
  try {
    const { bytesRead, buffer } = await h.read(Buffer.alloc(FILE_START_MAX), 0, FILE_START_MAX, 0);
    return fileKeyIdOf(buffer.subarray(0, bytesRead));
  } finally { await h.close(); }
}

// Number of files per key ID: Map. A damaged start is counted under null.
async function countPhotosByKey(dir = folder()) {
  const counts = new Map();
  for (const id of (await listFiles(dir)).encrypted) {
    const keyId = await keyIdOfFile(dir, id);
    counts.set(keyId, (counts.get(keyId) || 0) + 1);
  }
  return counts;
}

// Encrypts every file that is on another key again, with the active one. Safe while servers
// run: a photo's content never changes, and a file is replaced in one step.
// Returns { written, badCount, bad: [IDs], stopped }.
async function reencryptPhotos(pii, { dir = folder(), stopped = () => false, onProgress = () => {} } = {}) {
  const result = { written: 0, badCount: 0, bad: [], stopped: false };
  await removeTemporary(dir);
  let seen = 0;
  for (const id of (await listFiles(dir)).encrypted) {
    if (stopped()) return { ...result, stopped: true };
    if (await keyIdOfFile(dir, id) !== pii.activeKeyId) {
      try {
        await savePhoto(pii, id, await readPhoto(pii, id, dir), dir);
        result.written++;
      } catch (e) {
        if (!(e instanceof PhotoFileError)) throw e;
        result.badCount++;   // left as it is
        if (result.bad.length < MAX_IDS) result.bad.push(id);
      }
    }
    onProgress('photo files', ++seen, 'file(s)');
  }
  return result;
}

module.exports = {
  PhotoFileError, savePhoto, readPhoto, deletePhoto, listFiles, encryptPhotos, verifyPhotos, removeReadablePhotos, countPhotosByKey, reencryptPhotos,
};
