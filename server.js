'use strict';
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@thutasarpay.local').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me-admin';
const PRICE_MMK = 5000;
const TRIAL_MS = 24 * 60 * 60 * 1000; // အကောင့်အသစ် ၂၄ နာရီ အခမဲ့ စမ်းသုံးခွင့်
const PAYMENT_ACCOUNTS = {
  wavepay: { label: 'WavePay', number: '09768622544', name: 'Nay Zin Latt' },
  kbzpay: { label: 'KBZPay', number: '09691875044', name: 'Nay Zin Latt' },
};
const PAID_CATEGORIES = ['သရဲ/တစ္ဆေအသံဇာတ်လမ်း', 'ရုပ်ပြစာပေ'];
const CATEGORIES = [...PAID_CATEGORIES, 'ဝတ္ထုစာပေ', 'အခြားအသံဇာတ်လမ်း'];

// ===== Supabase Storage (optional) =====
// SUPABASE_URL + SUPABASE_SERVICE_KEY set  => book files / covers / receipts live in
//   bucket SUPABASE_BUCKET (default 'books', private), and the SQLite DB is backed up
//   to the same bucket and restored on startup when no local DB exists.
// Not set => original local-disk behaviour (uploads/ + data/app.db).
// No extra dependency: uses the Supabase Storage REST API via global fetch (Node >= 18).
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || 'books';
const SUPABASE_ENABLED = !!(SUPABASE_URL && SUPABASE_SERVICE_KEY);
// 'proxy' (default): server streams from Supabase, forwarding Range, access check on
//   every request. 'redirect': 302 to a short-lived signed URL (offloads bandwidth,
//   but the URL is shareable until it expires). Covers always redirect (they are public).
const SUPABASE_STREAM_MODE = (process.env.SUPABASE_STREAM_MODE || 'proxy').toLowerCase() === 'redirect' ? 'redirect' : 'proxy';
const SUPABASE_SIGNED_URL_TTL = Math.max(60, parseInt(process.env.SUPABASE_SIGNED_URL_TTL || '3600', 10) || 3600);
const DB_BACKUP_ENABLED = SUPABASE_ENABLED && !/^(0|false|no)$/i.test(process.env.SUPABASE_DB_BACKUP || '1');
const DB_BACKUP_PATH = process.env.SUPABASE_DB_BACKUP_PATH || '_db/app.db';
const DB_BACKUP_INTERVAL_MS = parseInt(process.env.SUPABASE_DB_BACKUP_INTERVAL_MS || '300000', 10);
const DB_BACKUP_DEBOUNCE_MS = parseInt(process.env.SUPABASE_DB_BACKUP_DEBOUNCE_MS || '5000', 10);
const DB_RESTORE_MODE = (process.env.SUPABASE_DB_RESTORE || 'auto').toLowerCase(); // auto | always | never
// Supabase free plan: ဖိုင်တစ်ဖိုင် 50MB အထိသာ တင်နိုင်သည်။ ထို့ကြောင့် 49MB ထက်
// ကြီးသော အသံဖိုင် (MP3) ကို တစ်ပိုင်းလျှင် 44MB အောက် အပိုင်းများအဖြစ်
// အလိုအလျောက် ခွဲ၍ တင်ပြီး parts စာရင်းအဖြစ် သိမ်းသည် (အောက်ရှိ
// parseStoredParts / uploadAudioInParts ကြည့်ပါ)။ Env ဖြင့် ပြောင်းနိုင်သည်
// (စမ်းသပ်မှုအတွက် သေးငယ်သော တန်ဖိုးများ သုံးနိုင်ရန် အပါအဝင်)။
const SUPABASE_SINGLE_MAX_BYTES = Math.max(1024,
  parseInt(process.env.SUPABASE_SINGLE_MAX_BYTES || '49000000', 10) || 49000000);
const AUDIO_PART_MAX_BYTES = Math.min(
  Math.max(1024, parseInt(process.env.AUDIO_PART_MAX_BYTES || '44000000', 10) || 44000000),
  Math.floor(SUPABASE_SINGLE_MAX_BYTES * 0.95));
const DB_PATH = path.join(DATA_DIR, 'app.db');
let db = null; // opened in openDb(), after optional Supabase DB restore

function supabaseHeaders(extra) {
  return Object.assign({ Authorization: 'Bearer ' + SUPABASE_SERVICE_KEY, apikey: SUPABASE_SERVICE_KEY }, extra || {});
}
function encodeKey(key) { return String(key).split('/').map(encodeURIComponent).join('/'); }
function objectUrl(key) {
  return SUPABASE_URL + '/storage/v1/object/' + encodeURIComponent(SUPABASE_BUCKET) + '/' + encodeKey(key);
}
async function supabaseError(res, what) {
  let body = '';
  try { body = (await res.text()).slice(0, 300); } catch {}
  return new Error(what + ' failed: HTTP ' + res.status + (body ? ' ' + body : ''));
}
async function ensureSupabaseBucket() {
  if (!SUPABASE_ENABLED) return;
  try {
    const res = await fetch(SUPABASE_URL + '/storage/v1/bucket', {
      method: 'POST',
      headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
      // Free plan ၏ ဖိုင်တစ်ဖိုင် ကန့်သတ်ချက် 50MB နှင့် ကိုက်ညီအောင် ထားသည်
      // (ထက်ကြီးသော အသံဖိုင်များကို အပိုင်းခွဲ၍ တင်သည်)။
      body: JSON.stringify({ id: SUPABASE_BUCKET, name: SUPABASE_BUCKET, public: false, file_size_limit: 50 * 1024 * 1024 }),
    });
    if (res.ok) { console.log('Supabase bucket created (private):', SUPABASE_BUCKET); return; }
    const txt = await res.text().catch(() => '');
    if (!/already exists|duplicate/i.test(txt))
      console.warn('Supabase bucket check: HTTP', res.status, txt.slice(0, 200), '(continuing; bucket may already exist)');
  } catch (e) { console.warn('Supabase bucket check failed (continuing):', e.message); }
}
// အသုံးပြုသူထံ မြန်မာလို တိုက်ရိုက်ပြရမည့် အမှား (error handler က expose စစ်သည်)
class UserError extends Error {
  constructor(message, status) { super(message); this.status = status || 400; this.expose = true; }
}
function isSizeLimitError(e) {
  return /413|payload too large|file size|exceed|too large|maximum.*size/i.test(String(e && e.message || e));
}
// Supabase တင်မှု မအောင်မြင်လျှင် ရှင်းလင်းသော မြန်မာအမှား ပြောင်းပေးသည်။
function uploadFailureError(e, kind) {
  if (e && e.expose) return e;
  console.error('Upload failed (' + (kind || 'file') + '):', e && e.message || e);
  if (isSizeLimitError(e)) {
    if (kind === 'audio')
      return new UserError('အသံဖိုင် တင်မရပါ။ Storage ၏ ဖိုင်တစ်ဖိုင် ကန့်သတ်ချက် (50MB) ကြောင့် အပိုင်းခွဲ၍ တင်သော်လည်း မအောင်မြင်ပါ။ အင်တာနက် စစ်ဆေးပြီး ထပ်တင်ကြည့်ပါ။ မရသေးလျှင် အသံဖိုင်ကို MP3 အဖြစ် ပြောင်း/ချုံ့ပြီး တင်ပါ။', 413);
    return new UserError('ဖိုင် တင်မရပါ။ Storage တွင် ဖိုင်တစ်ဖိုင် 50MB အထိသာ တင်နိုင်ပါသည်။ ဖိုင်ကို ချုံ့ပြီး (သို့မဟုတ် အပိုင်းခွဲပြီး) ထပ်တင်ပါ။', 413);
  }
  return new UserError('ဖိုင် တင်မရပါ။ အင်တာနက်/Storage အခြေအနေ စစ်ဆေးပြီး ထပ်ကြိုးစားပါ။', 502);
}
// range = {start, end} (end exclusive) ပေးလျှင် ဖိုင်၏ ထိုအပိုင်းကိုသာ တင်သည်။
async function supabaseUpload(key, localPath, contentType, cacheControl, range) {
  const stat = fs.statSync(localPath);
  const start = range ? range.start : 0;
  const end = range ? range.end : stat.size;
  const headers = supabaseHeaders({
    'Content-Type': contentType || 'application/octet-stream',
    'Content-Length': String(end - start),
    'x-upsert': 'true',
  });
  if (cacheControl) headers['Cache-Control'] = cacheControl;
  const res = await fetch(objectUrl(key), {
    method: 'POST', headers,
    body: end > start ? fs.createReadStream(localPath, { start, end: end - 1 }) : '', duplex: 'half',
  });
  if (!res.ok) throw await supabaseError(res, 'Supabase upload ' + key);
  await res.arrayBuffer().catch(() => {});
}
async function supabaseDownloadBuffer(key) {
  const res = await fetch(objectUrl(key), { headers: supabaseHeaders() });
  if (!res.ok) throw await supabaseError(res, 'Supabase download ' + key);
  return Buffer.from(await res.arrayBuffer());
}
async function supabaseSignedUrl(key) {
  const res = await fetch(
    SUPABASE_URL + '/storage/v1/object/sign/' + encodeURIComponent(SUPABASE_BUCKET) + '/' + encodeKey(key), {
      method: 'POST',
      headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ expiresIn: SUPABASE_SIGNED_URL_TTL }),
    });
  if (!res.ok) throw await supabaseError(res, 'Supabase signed URL ' + key);
  const data = await res.json();
  const signed = data.signedURL || data.signedUrl;
  if (!signed) throw new Error('Supabase signed URL: empty response');
  return signed.startsWith('http') ? signed
    : SUPABASE_URL + '/storage/v1' + (signed.startsWith('/') ? signed : '/' + signed);
}
async function supabaseDelete(keys) {
  const list = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
  if (!SUPABASE_ENABLED || !list.length) return;
  const res = await fetch(SUPABASE_URL + '/storage/v1/object/' + encodeURIComponent(SUPABASE_BUCKET), {
    method: 'DELETE',
    headers: supabaseHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ prefixes: list }),
  });
  if (!res.ok) throw await supabaseError(res, 'Supabase delete');
  await res.arrayBuffer().catch(() => {});
}
// Stored DB value: local mode = bare filename in UPLOAD_DIR;
// Supabase mode = object key, e.g. 'books/1735-ab12.mp3' or 'receipts/1735-cd34.jpg'.
// ကြီးသော အသံဖိုင် (Supabase mode) = JSON parts စာရင်း၊ ဥပမာ
//   {"v":1,"kind":"audio-parts","totalSize":123,"parts":[{"key":"books/…part001.mp3","size":…},…]}
// Multer always stages to local disk first; persistUpload then moves it to Supabase.
function parseStoredParts(stored) {
  if (!stored || typeof stored !== 'string' || !stored.startsWith('{')) return null;
  try {
    const d = JSON.parse(stored);
    if (d && d.kind === 'audio-parts' && Array.isArray(d.parts) && d.parts.length &&
        d.parts.every(x => x && typeof x.key === 'string'))
      return { parts: d.parts.map(x => ({ key: x.key, size: Number(x.size) || 0 })),
               totalSize: Number(d.totalSize) || d.parts.reduce((a, x) => a + (Number(x.size) || 0), 0) };
  } catch {}
  return null;
}

// ---- MP3 frame စစ်ဆေးချက် (အပိုင်းခွဲရာတွင် frame အဆုံးသတ်နေရာမှ ခွဲရန်) ----
// နောက်အပိုင်းသည် frame အစမှ စတင်မှ browser က သီးခြား ဖွင့်နိုင်သည်။
const MP3_BITRATES = {
  // [versionGroup][layer] -> kbps table (index 1..14); versionGroup: 1=MPEG1, 2=MPEG2/2.5
  1: { 1: [32,64,96,128,160,192,224,256,288,320,352,384,416,448],
       2: [32,48,56,64,80,96,112,128,160,192,224,256,320,384],
       3: [32,40,48,56,64,80,96,112,128,160,192,224,256,320] },
  2: { 1: [32,48,56,64,80,96,112,128,144,160,176,192,224,256],
       2: [8,16,24,32,40,48,56,64,80,96,112,128,144,160],
       3: [8,16,24,32,40,48,56,64,80,96,112,128,144,160] },
};
const MP3_SAMPLE_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
// buf[off..off+3] သည် MP3 frame header ဖြစ်လျှင် {frameLen, version, layer, sampleRate} ပြန်သည်။
function mp3FrameHeader(buf, off) {
  if (off + 4 > buf.length) return null;
  const h = buf.readUInt32BE(off);
  if ((h >>> 21) !== 0x7ff) return null;                    // sync
  const version = (h >>> 19) & 3, layerBits = (h >>> 17) & 3;
  const bitrateIdx = (h >>> 12) & 15, rateIdx = (h >>> 10) & 3, padding = (h >>> 9) & 1;
  if (version === 1 || layerBits === 0 || bitrateIdx === 0 || bitrateIdx === 15 || rateIdx === 3) return null;
  const layer = 4 - layerBits;                              // 1, 2 or 3
  const bitrate = MP3_BITRATES[version === 3 ? 1 : 2][layer][bitrateIdx - 1] * 1000;
  const sampleRate = MP3_SAMPLE_RATES[version][rateIdx];
  let frameLen;
  if (layer === 1) frameLen = (Math.floor(12 * bitrate / sampleRate) + padding) * 4;
  else if (layer === 2) frameLen = Math.floor(144 * bitrate / sampleRate) + padding;
  else frameLen = Math.floor((version === 3 ? 144 : 72) * bitrate / sampleRate) + padding;
  if (frameLen < 4) return null;
  return { frameLen, version, layer, sampleRate };
}
function readWindow(fd, start, len) {
  const buf = Buffer.alloc(len);
  const n = fs.readSync(fd, buf, 0, len, start);
  return buf.subarray(0, n);
}
// target (exclusive) မတိုင်မီ အနီးဆုံး MP3 frame အစနေရာကို ရှာသည်။ မတွေ့လျှင် target အတိုင်း။
function mp3CutPoint(fd, fileSize, start, target) {
  const SEARCH = 256 * 1024;
  const from = Math.max(start + 1, target - SEARCH);
  // နောက် frame ကိုပါ စစ်နိုင်ရန် target ကျော် အနည်းငယ် ဖတ်သည်
  const buf = readWindow(fd, from, Math.min(fileSize, target + 8192) - from);
  for (let pos = target - 4; pos >= from; pos--) {
    const hdr = mp3FrameHeader(buf, pos - from);
    if (!hdr) continue;
    // နောက် frame header နှင့်ပါ ကိုက်ညီမှ အစစ်အမှန် frame အစဟု ယူသည်
    // (အသံဒေတာထဲက တိုက်ဆိုင်သော sync အတုများကို ဖယ်ရန်)။
    const nextOff = pos - from + hdr.frameLen;
    if (pos + hdr.frameLen >= fileSize) return pos;
    const next = mp3FrameHeader(buf, nextOff);
    if (next && next.version === hdr.version && next.layer === hdr.layer &&
        next.sampleRate === hdr.sampleRate) return pos;
  }
  return target;
}
// ဖိုင်ကို AUDIO_PART_MAX_BYTES အောက် အပိုင်းများ [{start,end}] အဖြစ် စီစဉ်သည်။
function planAudioParts(localPath, size) {
  const fd = fs.openSync(localPath, 'r');
  try {
    const parts = [];
    let start = 0;
    while (size - start > AUDIO_PART_MAX_BYTES) {
      const target = start + AUDIO_PART_MAX_BYTES;
      let cut = mp3CutPoint(fd, size, start, target);
      if (cut <= start) cut = target; // လုံခြုံရေး: ရှေ့သို့ အမြဲ တိုးရမည်
      parts.push({ start, end: cut });
      start = cut;
    }
    parts.push({ start, end: size });
    return parts;
  } finally { fs.closeSync(fd); }
}
function looksLikeMp3(localPath) {
  const fd = fs.openSync(localPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const head = readWindow(fd, 0, Math.min(10, size));
    let off = 0;
    if (head.length >= 10 && head.toString('latin1', 0, 3) === 'ID3') {
      // ID3v2 header ကို ကျော်သည် (synchsafe size)။ Cover ပုံ ပါလျှင်
      // ID3 tag သည် 64KB ထက် ကြီးနိုင်သဖြင့် tag အဆုံးမှ စဖတ်သည်။
      off = 10 + ((head[6] & 0x7f) << 21 | (head[7] & 0x7f) << 14 | (head[8] & 0x7f) << 7 | (head[9] & 0x7f));
      if (head[5] & 0x10) off += 10; // footer
    }
    if (off >= size) return false;
    const buf = readWindow(fd, off, Math.min(8192, size - off));
    for (let i = 0; i + 4 <= buf.length && i < 4096; i++)
      if (mp3FrameHeader(buf, i)) return true;
    return false;
  } finally { fs.closeSync(fd); }
}
// ကြီးသော MP3 ကို အပိုင်းခွဲ၍ Supabase သို့ အစဉ်လိုက် တင်ပြီး parts JSON ပြန်သည်။
// မအောင်မြင်လျှင် တင်ပြီးသား အပိုင်းများကို ပြန်ဖျက်၍ မြန်မာအမှား ပစ်သည်။
async function uploadAudioInParts(localPath, filename, prefix, size, contentType) {
  if (!looksLikeMp3(localPath))
    throw new UserError('အသံဖိုင် 50MB ထက် ကြီးနေပါသည်။ Storage ကန့်သတ်ချက်ကြောင့် အလိုအလျောက် အပိုင်းခွဲနိုင်သော အမျိုးအစားမှာ MP3 သာ ဖြစ်ပါသည်။ ဖိုင်ကို MP3 အဖြစ် ပြောင်းပြီး (သို့မဟုတ် 50MB အောက် ချုံ့ပြီး) ထပ်တင်ပါ။', 413);
  const plan = planAudioParts(localPath, size);
  const ext = path.extname(filename) || '.mp3';
  const base = filename.slice(0, filename.length - ext.length);
  const parts = [];
  try {
    for (let i = 0; i < plan.length; i++) {
      const key = prefix + '/' + base + '.part' + String(i + 1).padStart(3, '0') + ext;
      await supabaseUpload(key, localPath, contentType || 'audio/mpeg', null, plan[i]);
      parts.push({ key, size: plan[i].end - plan[i].start });
      console.log('Audio part uploaded:', key, '(' + parts[i].size + ' bytes, ' +
        (i + 1) + '/' + plan.length + ')');
    }
  } catch (e) {
    if (parts.length)
      await supabaseDelete(parts.map(x => x.key)).catch(() => {});
    throw uploadFailureError(e, 'audio');
  }
  return JSON.stringify({ v: 1, kind: 'audio-parts', totalSize: size, parts });
}
async function persistUpload(file, prefix, kind) {
  if (!file) return null;
  if (!SUPABASE_ENABLED) return file.filename;
  try {
    const size = fs.statSync(file.path).size;
    // ကြီးသော အသံဖိုင်သာ အပိုင်းခွဲသည်။ သေးသောဖိုင်များ ယခင်အတိုင်း တစ်ဖိုင်တည်း။
    if (kind === 'audio' && size > SUPABASE_SINGLE_MAX_BYTES) {
      const stored = await uploadAudioInParts(file.path, file.filename, prefix, size,
        mimeFor(file.filename, file.mimetype));
      fs.unlink(file.path, () => {});
      return stored;
    }
    const key = prefix + '/' + file.filename;
    await supabaseUpload(key, file.path, mimeFor(file.filename, file.mimetype));
    fs.unlink(file.path, () => {});
    return key;
  } catch (e) { throw uploadFailureError(e, kind); }
}
// Persist several uploads; on any failure, remove the ones that succeeded.
async function persistUploads(pairs) { // [[file, prefix, kind], ...] -> [storedValue|null, ...]
  const results = await Promise.allSettled(pairs.map(([f, prefix, kind]) => persistUpload(f, prefix, kind)));
  const failed = results.find(r => r.status === 'rejected');
  if (failed) {
    await Promise.all(results.filter(r => r.status === 'fulfilled' && r.value)
      .map(r => deleteStoredFile(r.value)));
    throw failed.reason;
  }
  return results.map(r => r.value);
}
function cleanupTempUploads(files) {
  if (!files) return;
  const list = Array.isArray(files) ? files : Object.values(files).flat();
  for (const f of list) if (f && f.path) fs.unlink(f.path, () => {});
}
async function deleteStoredFile(stored) {
  if (!stored) return;
  const parsed = parseStoredParts(stored);
  const keys = parsed ? parsed.parts.map(x => x.key) : [stored];
  for (const k of keys) fs.unlink(path.join(UPLOAD_DIR, path.basename(k)), () => {});
  if (SUPABASE_ENABLED) {
    const remote = keys.filter(k => String(k).includes('/'));
    if (remote.length) {
      try { await supabaseDelete(remote); }
      catch (e) { console.warn('Supabase delete failed for', remote.join(','), '-', e.message); }
    }
  }
}
async function getStoredBuffer(stored) {
  const localPath = path.join(UPLOAD_DIR, path.basename(stored));
  if (fs.existsSync(localPath))
    return { buf: fs.readFileSync(localPath), mtimeMs: fs.statSync(localPath).mtimeMs };
  if (SUPABASE_ENABLED) return { buf: await supabaseDownloadBuffer(stored), mtimeMs: null };
  throw new Error('file not found: ' + stored);
}

// ---- SQLite DB backup / restore via Supabase Storage ----
// Backup: consistent snapshot via VACUUM INTO, uploaded to DB_BACKUP_PATH.
//   Triggered (debounced) after mutating API calls, periodically, and on SIGTERM/SIGINT.
// Restore: on startup, only when the local DB is missing/empty (ephemeral disk),
//   unless SUPABASE_DB_RESTORE=always. 'never' disables restore.
let dbBackupInFlight = false, dbBackupQueued = false, dbBackupTimer = null;
async function backupDb(reason) {
  if (!DB_BACKUP_ENABLED || !db) return false;
  if (dbBackupInFlight) { dbBackupQueued = true; return false; }
  dbBackupInFlight = true;
  const tmp = path.join(DATA_DIR, '.app-backup-' + process.pid + '.db');
  try {
    fs.rmSync(tmp, { force: true });
    db.exec("VACUUM INTO '" + tmp.replace(/'/g, "''") + "'");
    await supabaseUpload(DB_BACKUP_PATH, tmp, 'application/octet-stream', 'no-cache');
    console.log('DB backed up to Supabase Storage:', DB_BACKUP_PATH, reason ? '(' + reason + ')' : '');
    return true;
  } catch (e) {
    console.warn('DB backup to Supabase failed:', e.message);
    return false;
  } finally {
    fs.rmSync(tmp, { force: true });
    dbBackupInFlight = false;
    if (dbBackupQueued) { dbBackupQueued = false; setTimeout(() => backupDb('queued'), 1000).unref(); }
  }
}
function markDbDirty() {
  if (!DB_BACKUP_ENABLED) return;
  if (dbBackupTimer) clearTimeout(dbBackupTimer);
  dbBackupTimer = setTimeout(() => { dbBackupTimer = null; backupDb('change'); },
    Math.max(0, DB_BACKUP_DEBOUNCE_MS));
  if (dbBackupTimer.unref) dbBackupTimer.unref();
}
async function restoreDbIfNeeded() {
  if (!DB_BACKUP_ENABLED || DB_RESTORE_MODE === 'never') return;
  const localExists = fs.existsSync(DB_PATH) && fs.statSync(DB_PATH).size > 0;
  if (localExists && DB_RESTORE_MODE !== 'always') {
    console.log('Local DB exists; skipping Supabase DB restore (SUPABASE_DB_RESTORE=always to force).');
    return;
  }
  let buf;
  try { buf = await supabaseDownloadBuffer(DB_BACKUP_PATH); }
  catch (e) {
    console.log('No Supabase DB backup restored (' + e.message + '); starting with local/fresh DB.');
    return;
  }
  if (!buf || buf.length < 100 || buf.toString('latin1', 0, 15) !== 'SQLite format 3') {
    console.warn('Supabase DB backup is not a valid SQLite file; ignoring it.');
    return;
  }
  if (localExists) {
    const keep = DB_PATH + '.pre-restore-' + Date.now();
    fs.renameSync(DB_PATH, keep);
    console.log('Previous local DB kept as', keep);
  }
  for (const suf of ['-wal', '-shm', '-journal']) fs.rmSync(DB_PATH + suf, { force: true });
  const tmp = DB_PATH + '.restore-tmp';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, DB_PATH);
  console.log('DB restored from Supabase Storage:', DB_BACKUP_PATH, '(' + buf.length + ' bytes)');
}

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
function openDb() {
  db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, login_id TEXT UNIQUE NOT NULL,
  pass_hash TEXT NOT NULL, is_admin INTEGER DEFAULT 0,
  unlock_until INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS books(
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, author TEXT, chapter TEXT,
  description TEXT, category TEXT NOT NULL, paid INTEGER DEFAULT 0,
  audio_file TEXT, audio_name TEXT, pdf_file TEXT, pdf_name TEXT, cover_file TEXT,
  downloads INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payments(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, method TEXT NOT NULL,
  amount INTEGER NOT NULL, receipt_file TEXT, receipt_hash TEXT, ocr_text TEXT,
  status TEXT NOT NULL DEFAULT 'pending', note TEXT, created_at INTEGER NOT NULL,
  reviewed_at INTEGER);
CREATE TABLE IF NOT EXISTS library(
  user_id INTEGER NOT NULL, book_id INTEGER NOT NULL, favorite INTEGER DEFAULT 0,
  progress REAL DEFAULT 0, last_at INTEGER NOT NULL, PRIMARY KEY(user_id, book_id));
CREATE TABLE IF NOT EXISTS download_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, book_id INTEGER NOT NULL,
  kind TEXT, created_at INTEGER NOT NULL);
`);

// Migration: receipt original filename/mime (any file type)
for (const col of ['receipt_name TEXT','receipt_mime TEXT']) {
  try { db.exec('ALTER TABLE payments ADD COLUMN ' + col); } catch {}
}
  seedAdmin();
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(pw, stored) {
  try {
    const [salt, hash] = stored.split(':');
    const test = crypto.scryptSync(pw, salt, 64);
    return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
  } catch { return false; }
}
function normalizeLogin(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (s.includes('@')) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
  let d = s.replace(/[\s\-()]/g, '');
  if (d.startsWith('+959')) d = '09' + d.slice(4);
  else if (d.startsWith('959')) d = '09' + d.slice(3);
  return /^09\d{7,9}$/.test(d) ? d : null;
}
function now() { return Date.now(); }
// ၂၄ နာရီ အခမဲ့ စမ်းသုံးခွင့် — အကောင့်ဖွင့်ချိန် (created_at) မှ တွက်သည်။ Admin မပါ။
function trialInfo(u) {
  if (!u || u.is_admin) return { trialActive: false, trialUntil: 0, trialRemainingMs: 0 };
  const until = (u.created_at || 0) + TRIAL_MS;
  const remaining = until - now();
  return { trialActive: remaining > 0, trialUntil: until, trialRemainingMs: Math.max(0, remaining) };
}
// Paid ကဏ္ဍ ဝင်ခွင့် ရှိမရှိ — Admin / ငွေပေးပြီး Unlock / Trial ကာလအတွင်း
function hasAccess(u) {
  return !!(u && (u.is_admin || u.unlock_until > now() || trialInfo(u).trialActive));
}
function publicUser(u) {
  const t = trialInfo(u);
  return { id: u.id, name: u.name, loginId: u.login_id, isAdmin: !!u.is_admin,
    createdAt: u.created_at,
    unlockUntil: u.unlock_until,
    paidUnlocked: u.is_admin === 1 || u.unlock_until > now(),
    trialActive: t.trialActive, trialUntil: t.trialUntil, trialRemainingMs: t.trialRemainingMs,
    unlocked: hasAccess(u) };
}
// seed admin
function seedAdmin() {
  const existing = db.prepare('SELECT * FROM users WHERE login_id=?').get(ADMIN_EMAIL);
  if (!existing) {
    db.prepare('INSERT INTO users(name,login_id,pass_hash,is_admin,unlock_until,created_at) VALUES(?,?,?,?,?,?)')
      .run('Admin', ADMIN_EMAIL, hashPassword(ADMIN_PASSWORD), 1, now() + 100 * 365 * 864e5, now());
    console.log('Admin account created:', ADMIN_EMAIL);
  }
}

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : (req.query.token || '');
  req.user = null;
  if (token) {
    const th = crypto.createHash('sha256').update(token).digest('hex');
    const row = db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?').get(th);
    if (row) req.user = row;
  }
  next();
}
function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'အကောင့်ဝင်ရန် လိုအပ်ပါသည်။' });
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user || !req.user.is_admin) return res.status(403).json({ error: 'ပိုင်ရှင်သာ ပြုလုပ်နိုင်ပါသည်။' });
  next();
}
app.use('/api', auth);
// Any successful mutating API call schedules a (debounced) DB backup to Supabase.
app.use('/api', (req, res, next) => {
  if (DB_BACKUP_ENABLED && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method))
    res.on('finish', () => { if (res.statusCode < 400) markDbDirty(); });
  next();
});

function makeSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const th = crypto.createHash('sha256').update(token).digest('hex');
  db.prepare('INSERT INTO sessions(token_hash,user_id,created_at) VALUES(?,?,?)').run(th, userId, now());
  return token;
}

app.post('/api/auth/signup', (req, res) => {
  const { name, loginId, password } = req.body || {};
  const id = normalizeLogin(loginId);
  if (!id) return res.status(400).json({ error: 'Gmail လိပ်စာ သို့မဟုတ် မြန်မာဖုန်းနံပါတ် (09…) မှန်ကန်စွာ ထည့်ပါ။' });
  if (!password || password.length < 8) return res.status(400).json({ error: 'Password အနည်းဆုံး ၈ လုံး ထားပါ။' });
  if (db.prepare('SELECT id FROM users WHERE login_id=?').get(id))
    return res.status(409).json({ error: 'ဒီအကောင့် ရှိပြီးသားပါ။ Login ဝင်ပါ။' });
  const info = db.prepare('INSERT INTO users(name,login_id,pass_hash,created_at) VALUES(?,?,?,?)')
    .run((name || '').trim() || 'အသုံးပြုသူ', id, hashPassword(password), now());
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid);
  res.json({ token: makeSession(user.id), user: publicUser(user) });
});
app.post('/api/auth/login', (req, res) => {
  const id = normalizeLogin(req.body && req.body.loginId);
  const user = id && db.prepare('SELECT * FROM users WHERE login_id=?').get(id);
  if (!user || !verifyPassword(String(req.body.password || ''), user.pass_hash))
    return res.status(401).json({ error: 'အကောင့် သို့မဟုတ် Password မှားနေပါသည်။' });
  res.json({ token: makeSession(user.id), user: publicUser(user) });
});
app.get('/api/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));
app.post('/api/auth/logout', requireAuth, (req, res) => {
  const token = (req.headers.authorization || '').slice(7);
  db.prepare('DELETE FROM sessions WHERE token_hash=?')
    .run(crypto.createHash('sha256').update(token).digest('hex'));
  res.json({ ok: true });
});

function bookRow(b, user) {
  const unlocked = !b.paid || hasAccess(user);
  const audioParts = parseStoredParts(b.audio_file);
  return { id: b.id, title: b.title, author: b.author, chapter: b.chapter,
    description: b.description, category: b.category, paid: !!b.paid, locked: !unlocked,
    hasAudio: !!b.audio_file, hasPdf: !!b.pdf_file,
    // အပိုင်းခွဲထားသော အသံဖိုင်: အပိုင်းအရေအတွက်နှင့် အပိုင်းအရွယ်များသာ ပေးသည်
    // (object key များ မပေးပါ။ Player က ?part=N ဖြင့် တောင်းသည်။
    //  အရွယ်များဖြင့် စုစုပေါင်းကြာချိန်/seek နေရာကို ခန့်မှန်းရန် သုံးသည်။)
    audioParts: audioParts ? audioParts.parts.length : (b.audio_file ? 1 : 0),
    audioPartSizes: audioParts ? audioParts.parts.map(x => x.size) : null,
    coverUrl: b.cover_file ? '/api/books/' + b.id + '/cover?v=' +
      crypto.createHash('sha256').update(b.cover_file).digest('hex').slice(0, 8) : null,
    downloads: b.downloads, createdAt: b.created_at };
}
app.get('/api/books', (req, res) => {
  const rows = db.prepare('SELECT * FROM books ORDER BY created_at DESC').all();
  res.json({ books: rows.map(b => bookRow(b, req.user)), categories: CATEGORIES,
    paidCategories: PAID_CATEGORIES, price: PRICE_MMK, accounts: PAYMENT_ACCOUNTS,
    user: req.user ? publicUser(req.user) : null });
});

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, Date.now() + '-' + crypto.randomBytes(6).toString('hex') + path.extname(file.originalname || '').toLowerCase()),
  }),
  limits: { fileSize: 200 * 1024 * 1024 },
});
const bookUpload = upload.fields([
  { name: 'audio', maxCount: 1 }, { name: 'pdf', maxCount: 1 }, { name: 'cover', maxCount: 1 },
]);
app.post('/api/admin/books', requireAdmin, bookUpload, async (req, res, next) => {
  let inserted = false;
  try {
    const { title, author, chapter, description, category } = req.body;
    if (!title || !CATEGORIES.includes(category)) {
      cleanupTempUploads(req.files);
      return res.status(400).json({ error: 'စာအုပ်အမည်နှင့် ကဏ္ဍ လိုအပ်ပါသည်။' });
    }
    const paid = req.body.paid !== undefined ? (req.body.paid === '1' || req.body.paid === 'true' ? 1 : 0)
      : (PAID_CATEGORIES.includes(category) ? 1 : 0);
    const f = req.files || {};
    const [audioFile, pdfFile, coverFile] = await persistUploads([
      [f.audio && f.audio[0], 'books', 'audio'],
      [f.pdf && f.pdf[0], 'books', 'pdf'],
      [f.cover && f.cover[0], 'books', 'cover'],
    ]);
    const info = db.prepare(`INSERT INTO books(title,author,chapter,description,category,paid,
      audio_file,audio_name,pdf_file,pdf_name,cover_file,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(title, author || '', chapter || '', description || '', category, paid,
        audioFile, f.audio ? f.audio[0].originalname : null,
        pdfFile, f.pdf ? f.pdf[0].originalname : null,
        coverFile, now());
    inserted = true;
    const b = db.prepare('SELECT * FROM books WHERE id=?').get(info.lastInsertRowid);
    res.json({ book: bookRow(b, req.user) });
  } catch (e) {
    if (!inserted) cleanupTempUploads(req.files);
    next(e);
  }
});
app.put('/api/admin/books/:id', requireAdmin, bookUpload, async (req, res, next) => {
  try {
    const b = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
    if (!b) { cleanupTempUploads(req.files); return res.status(404).json({ error: 'စာအုပ် မတွေ့ပါ။' }); }
    const f = req.files || {};
    const paid = req.body.paid !== undefined ? (req.body.paid === '1' || req.body.paid === 'true' ? 1 : 0) : b.paid;
    const [audioFile, pdfFile, coverFile] = await persistUploads([
      [f.audio && f.audio[0], 'books', 'audio'],
      [f.pdf && f.pdf[0], 'books', 'pdf'],
      [f.cover && f.cover[0], 'books', 'cover'],
    ]);
    db.prepare(`UPDATE books SET title=?,author=?,chapter=?,description=?,category=?,paid=?,
      audio_file=?,audio_name=?,pdf_file=?,pdf_name=?,cover_file=? WHERE id=?`)
      .run(req.body.title || b.title, req.body.author ?? b.author, req.body.chapter ?? b.chapter,
        req.body.description ?? b.description, req.body.category || b.category, paid,
        audioFile || b.audio_file, f.audio ? f.audio[0].originalname : b.audio_name,
        pdfFile || b.pdf_file, f.pdf ? f.pdf[0].originalname : b.pdf_name,
        coverFile || b.cover_file, b.id);
    // Remove replaced files from local disk / Supabase Storage.
    const replaced = [];
    if (audioFile && b.audio_file) replaced.push(b.audio_file);
    if (pdfFile && b.pdf_file) replaced.push(b.pdf_file);
    if (coverFile && b.cover_file) replaced.push(b.cover_file);
    await Promise.all(replaced.map(v => deleteStoredFile(v)));
    res.json({ book: bookRow(db.prepare('SELECT * FROM books WHERE id=?').get(b.id), req.user) });
  } catch (e) { cleanupTempUploads(req.files); next(e); }
});
app.delete('/api/admin/books/:id', requireAdmin, async (req, res, next) => {
  try {
    const b = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
    if (!b) return res.status(404).json({ error: 'စာအုပ် မတွေ့ပါ။' });
    await Promise.all([b.audio_file, b.pdf_file, b.cover_file].map(v => deleteStoredFile(v)));
    db.prepare('DELETE FROM books WHERE id=?').run(b.id);
    db.prepare('DELETE FROM library WHERE book_id=?').run(b.id);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Range streaming with access check
const MIME = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.heic': 'image/heic', '.heif': 'image/heif',
  '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.json': 'application/json',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
function mimeFor(filename, storedMime) {
  return MIME[path.extname(filename || '').toLowerCase()] || storedMime || 'application/octet-stream';
}
function streamLocalFile(req, res, filePath, filename, downloadName, storedMime) {
  const stat = fs.statSync(filePath);
  const type = mimeFor(filename, storedMime);
  const range = req.headers.range;
  res.setHeader('Content-Type', type);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const dispName = downloadName || path.basename(filename);
  res.setHeader('Content-Disposition', "inline; filename*=UTF-8''" + encodeURIComponent(dispName));
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (start > end || start >= stat.size) { res.status(416).setHeader('Content-Range', 'bytes */' + stat.size); return res.end(); }
    end = Math.min(end, stat.size - 1);
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', end - start + 1);
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.setHeader('Content-Length', stat.size);
    fs.createReadStream(filePath).pipe(res);
  }
}
// Serve a stored file from local disk if present, else from Supabase Storage:
// signed-URL redirect (covers, or SUPABASE_STREAM_MODE=redirect) or Range proxy.
async function streamStoredFile(req, res, stored, downloadName, storedMime, opts) {
  opts = opts || {};
  const localPath = path.join(UPLOAD_DIR, path.basename(stored));
  if (fs.existsSync(localPath))
    return streamLocalFile(req, res, localPath, stored, downloadName, storedMime);
  if (!SUPABASE_ENABLED)
    return res.status(404).json({ error: 'ဖိုင် မတွေ့ပါ။' });
  if (SUPABASE_STREAM_MODE === 'redirect' || opts.redirect) {
    try {
      const url = await supabaseSignedUrl(stored);
      res.setHeader('Cache-Control', opts.public ? 'public, max-age=3600' : 'private, no-store');
      return res.redirect(302, url);
    } catch (e) {
      console.warn('Signed URL failed for', stored, '-', e.message, '(falling back to proxy)');
    }
  }
  // Proxy: forward Range so audio seeking / PDF partial loading keep working.
  // Bare legacy names (pre-Supabase rows not yet migrated) also try known prefixes.
  const candidates = String(stored).includes('/') ? [stored]
    : [stored, 'books/' + stored, 'receipts/' + stored];
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  let upstream = null;
  for (let idx = 0; idx < candidates.length; idx++) {
    const headers = supabaseHeaders();
    if (req.headers.range) headers.Range = req.headers.range;
    if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];
    upstream = await fetch(objectUrl(candidates[idx]), { headers, signal: ac.signal });
    if (upstream.status !== 404 || idx === candidates.length - 1) break;
    await upstream.arrayBuffer().catch(() => {});
  }
  if (upstream.status === 416) {
    const cr = upstream.headers.get('content-range');
    if (cr) res.setHeader('Content-Range', cr);
    await upstream.arrayBuffer().catch(() => {});
    return res.status(416).end();
  }
  if (!upstream.ok) {
    const status = upstream.status === 404 ? 404 : 502;
    await upstream.arrayBuffer().catch(() => {});
    return res.status(status).json({ error: status === 404 ? 'ဖိုင် မတွေ့ပါ။' : 'Storage မှ ဖိုင်ယူ၍ မရပါ။' });
  }
  res.status(upstream.status); // 200 or 206
  res.setHeader('Content-Type', mimeFor(stored, storedMime));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', opts.public ? 'public, max-age=3600' : 'private, no-store');
  const dispName = downloadName || path.basename(stored);
  res.setHeader('Content-Disposition', "inline; filename*=UTF-8''" + encodeURIComponent(dispName));
  for (const h of ['content-length', 'content-range', 'etag', 'last-modified']) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  if (!upstream.body) return res.end();
  Readable.fromWeb(upstream.body)
    .on('error', () => { try { res.destroy(); } catch {} })
    .pipe(res);
}
app.get('/api/books/:id/cover', async (req, res, next) => {
  try {
    const b = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
    if (!b || !b.cover_file) return res.status(404).end();
    await streamStoredFile(req, res, b.cover_file, null, null, { redirect: true, public: true });
  } catch (e) { if (!res.headersSent) next(e); }
});
app.get('/api/books/:id/:kind(audio|pdf)', async (req, res, next) => {
  try {
    const b = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
    if (!b) return res.status(404).json({ error: 'စာအုပ် မတွေ့ပါ။' });
    const file = req.params.kind === 'audio' ? b.audio_file : b.pdf_file;
    if (!file) return res.status(404).json({ error: 'ဖိုင် မရှိပါ။' });
    if (b.paid && !hasAccess(req.user))
      return res.status(403).json({ error: 'ဒီကဏ္ဍကို Unlock လုပ်ရန် လိုအပ်ပါသည်။ (၂၄ နာရီ အခမဲ့ စမ်းသုံးခွင့် ကုန်သွားပါပြီ သို့မဟုတ် အကောင့်မဝင်ရသေးပါ)' });
    // အပိုင်းခွဲထားသော အသံဖိုင်: ?part=N ဖြင့် အပိုင်းတစ်ခုချင်း ပေးသည်။
    let stored = file, partIdx = 0;
    const parsedParts = req.params.kind === 'audio' ? parseStoredParts(file) : null;
    if (parsedParts || req.query.part !== undefined) {
      partIdx = parseInt(req.query.part || '0', 10);
      const count = parsedParts ? parsedParts.parts.length : 1;
      if (!Number.isInteger(partIdx) || partIdx < 0 || partIdx >= count)
        return res.status(404).json({ error: 'အသံဖိုင် အပိုင်း မတွေ့ပါ။' });
      if (parsedParts) stored = parsedParts.parts[partIdx].key;
    }
    const isThumb = req.query.thumb === '1' || req.query.preview === '1';
    // Download ရေတွက်ခြင်းကို ပထမအပိုင်း စဖွင့်ချိန်တွင်သာ လုပ်သည်
    // (နောက်အပိုင်းများနှင့် ကြိုတင် preload လုပ်ခြင်းကို ထပ်မရေတွက်ပါ)။
    if (!isThumb && partIdx === 0 && req.query.preload !== '1' &&
        (!req.headers.range || /^bytes=0-/.test(req.headers.range))) {
      db.prepare('UPDATE books SET downloads=downloads+1 WHERE id=?').run(b.id);
      db.prepare('INSERT INTO download_events(user_id,book_id,kind,created_at) VALUES(?,?,?,?)')
        .run(req.user ? req.user.id : null, b.id, req.params.kind, now());
      if (req.user) db.prepare(`INSERT INTO library(user_id,book_id,last_at) VALUES(?,?,?)
        ON CONFLICT(user_id,book_id) DO UPDATE SET last_at=excluded.last_at`).run(req.user.id, b.id, now());
    }
    await streamStoredFile(req, res, stored, req.params.kind === 'audio' ? b.audio_name : b.pdf_name);
  } catch (e) { if (!res.headersSent) next(e); }
});

// Library
app.get('/api/my/library', requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT b.*, l.favorite, l.progress, l.last_at FROM library l
    JOIN books b ON b.id=l.book_id WHERE l.user_id=? ORDER BY l.last_at DESC`).all(req.user.id);
  res.json({ items: rows.map(b => ({ ...bookRow(b, req.user), favorite: !!b.favorite, progress: b.progress })) });
});
app.post('/api/my/library/:bookId', requireAuth, (req, res) => {
  const { favorite, progress } = req.body || {};
  db.prepare(`INSERT INTO library(user_id,book_id,favorite,progress,last_at) VALUES(?,?,?,?,?)
    ON CONFLICT(user_id,book_id) DO UPDATE SET
      favorite=COALESCE(?,favorite), progress=COALESCE(?,progress), last_at=excluded.last_at`)
    .run(req.user.id, req.params.bookId, favorite ? 1 : 0, progress || 0, now(),
      favorite === undefined ? null : (favorite ? 1 : 0), progress === undefined ? null : progress);
  res.json({ ok: true });
});

// Payments
async function ocrReceipt(filePath) {
  try {
    const Tesseract = require('tesseract.js');
    const { data } = await Tesseract.recognize(filePath, 'eng');
    return data.text || '';
  } catch { return ''; }
}
function grantMonth(userId) {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(userId);
  const base = Math.max(now(), u.unlock_until || 0);
  const until = base + 30 * 864e5;
  db.prepare('UPDATE users SET unlock_until=? WHERE id=?').run(until, userId);
  return until;
}
app.post('/api/payments', requireAuth, upload.single('receipt'), async (req, res, next) => {
  let persisted = false;
  try {
    const method = req.body.method;
    if (!PAYMENT_ACCOUNTS[method]) {
      cleanupTempUploads(req.file ? [req.file] : []);
      return res.status(400).json({ error: 'WavePay သို့မဟုတ် KBZPay ရွေးပါ။' });
    }
    if (!req.file) return res.status(400).json({ error: 'ပြေစာဖိုင် တင်ပေးပါ။' });
    // Hash + OCR run on the local staging file before it is moved to Supabase.
    const buf = fs.readFileSync(req.file.path);
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    const dup = db.prepare("SELECT id FROM payments WHERE receipt_hash=? AND status!='rejected'").get(hash);
    if (dup) {
      cleanupTempUploads([req.file]);
      return res.status(409).json({ error: 'ဒီပြေစာကို သုံးပြီးသားပါ။ ပြေစာအသစ် တင်ပေးပါ။' });
    }
    const isImage = /^image\//.test(req.file.mimetype || '') || /\.(jpe?g|png|webp|gif|bmp)$/i.test(req.file.originalname || '');
    const text = isImage ? await ocrReceipt(req.file.path) : '';
    const flat = text.replace(/[\s,]/g, '').toLowerCase();
    const nameOk = flat.includes('nayzinlatt');
    const amountOk = flat.includes('5000');
    let status = 'pending', note = 'ပိုင်ရှင် စစ်ဆေးရန် စောင့်ဆိုင်းနေပါသည်။';
    const receiptFile = await persistUpload(req.file, 'receipts', 'receipt');
    persisted = true;
    let info;
    try {
      info = db.prepare(`INSERT INTO payments(user_id,method,amount,receipt_file,receipt_hash,ocr_text,status,note,created_at,receipt_name,receipt_mime)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(req.user.id, method, PRICE_MMK, receiptFile, hash, text.slice(0, 2000), status, note, now(),
          req.file.originalname || req.file.filename, req.file.mimetype || mimeFor(req.file.filename));
    } catch (e) { await deleteStoredFile(receiptFile); throw e; }
    if (nameOk && amountOk) {
      status = 'approved'; note = 'အလိုအလျောက် စစ်ဆေးအောင်မြင်ပါသည်။';
      db.prepare('UPDATE payments SET status=?,note=?,reviewed_at=? WHERE id=?').run(status, note, now(), info.lastInsertRowid);
      grantMonth(req.user.id);
    }
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
    res.json({ status, note, user: publicUser(user) });
  } catch (e) {
    if (!persisted && req.file) cleanupTempUploads([req.file]);
    next(e);
  }
});
app.get('/api/my/payments', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT id,method,amount,status,note,created_at FROM payments WHERE user_id=? ORDER BY created_at DESC').all(req.user.id);
  res.json({ payments: rows, user: publicUser(req.user) });
});
app.get('/api/admin/payments', requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT p.*, u.name AS user_name, u.login_id FROM payments p
    JOIN users u ON u.id=p.user_id ORDER BY (p.status='pending') DESC, p.created_at DESC LIMIT 200`).all();
  res.json({ payments: rows.map(p => {
    const receiptMime = p.receipt_mime || (p.receipt_file ? mimeFor(p.receipt_file) : null);
    const receiptName = p.receipt_name || p.receipt_file || null;
    return { id: p.id, paymentId: p.id, user_id: p.user_id, userId: p.user_id,
      user_name: p.user_name, userName: p.user_name, login_id: p.login_id, loginId: p.login_id,
      method: p.method, amount: p.amount, status: p.status, note: p.note,
      created_at: p.created_at, createdAt: p.created_at, reviewed_at: p.reviewed_at, reviewedAt: p.reviewed_at,
      receipt_file: p.receipt_file, receiptFilename: receiptName, receipt_name: receiptName,
      receipt_mime: receiptMime, receiptMime,
      receiptUrl: p.receipt_file ? '/api/admin/payments/' + p.id + '/receipt' : null };
  }) });
});
app.get('/api/admin/payments/:id/receipt', requireAdmin, async (req, res, next) => {
  try {
    const p = db.prepare('SELECT * FROM payments WHERE id=?').get(req.params.id);
    if (!p || !p.receipt_file) return res.status(404).end();
    await streamStoredFile(req, res, p.receipt_file, p.receipt_name || p.receipt_file, p.receipt_mime);
  } catch (e) { if (!res.headersSent) next(e); }
});
app.post('/api/admin/payments/:id/:action(approve|reject)', requireAdmin, (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id=?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'ငွေပေးချေမှု မတွေ့ပါ။' });
  if (p.status === 'approved') return res.json({ ok: true, status: 'approved' });
  if (req.params.action === 'approve') {
    db.prepare("UPDATE payments SET status='approved',note='ပိုင်ရှင် အတည်ပြုပြီး',reviewed_at=? WHERE id=?").run(now(), p.id);
    grantMonth(p.user_id);
  } else {
    db.prepare("UPDATE payments SET status='rejected',note='ပိုင်ရှင် ပယ်ချပြီး',reviewed_at=? WHERE id=?").run(now(), p.id);
  }
  res.json({ ok: true, status: req.params.action === 'approve' ? 'approved' : 'rejected' });
});

// ===== AI ပြေစာအတု စစ်ဆေးရန် (heuristic — external AI API မဟုတ်ပါ) =====
// ဖိုင်အချက်အလက်၊ hash ထပ်နေမှု၊ OCR စာသား၊ ပုံအရွယ်အစား/EXIF စသည့် စည်းမျဉ်းအခြေပြု စစ်ဆေးချက်များသာ ဖြစ်သည်။
function mmDigitsToEn(str) {
  return String(str || '').replace(/[၀-၉]/g, d => '၀၁၂၃၄၅၆၇၈၉'.indexOf(d));
}
function imageInfo(buf) {
  const info = { format: null, width: null, height: null, exif: false, exifSoftware: null, exifDateTime: null, editingSoftware: null };
  if (!buf || buf.length < 12) return info;
  try {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) { // PNG
      info.format = 'png';
      if (buf.length >= 24) { info.width = buf.readUInt32BE(16); info.height = buf.readUInt32BE(20); }
    } else if (buf[0] === 0xff && buf[1] === 0xd8) { // JPEG
      info.format = 'jpeg';
      let off = 2;
      while (off + 4 <= buf.length) {
        if (buf[off] !== 0xff) break;
        const marker = buf[off + 1];
        const len = buf.readUInt16BE(off + 2);
        if (len < 2 || off + 2 + len > buf.length + 2) break;
        const seg = buf.subarray(off + 4, Math.min(off + 2 + len, buf.length));
        if (marker === 0xe1 && seg.length > 6 && seg.toString('latin1', 0, 4) === 'Exif') {
          info.exif = true;
          const txt = seg.toString('latin1');
          const sw = txt.match(/(Adobe Photoshop[^\x00]*|GIMP[^\x00]*|Canva[^\x00]*|Picsart[^\x00]*|Snapseed[^\x00]*|Lightroom[^\x00]*|Paint\.NET[^\x00]*)/i);
          if (sw) info.exifSoftware = sw[1].trim().slice(0, 80);
          const dt = txt.match(/(20\d\d):(0[1-9]|1[0-2]):([0-3]\d) ([0-2]\d):([0-5]\d):([0-5]\d)/);
          if (dt) info.exifDateTime = `${dt[1]}-${dt[2]}-${dt[3]} ${dt[4]}:${dt[5]}:${dt[6]}`;
        }
        if ([0xc0, 0xc1, 0xc2].includes(marker) && seg.length >= 5) {
          info.height = seg.readUInt16BE(1); info.width = seg.readUInt16BE(3);
        }
        if (marker === 0xda) break; // start of scan
        off += 2 + len;
      }
    } else if (buf.toString('latin1', 0, 3) === 'GIF') {
      info.format = 'gif'; info.width = buf.readUInt16LE(6); info.height = buf.readUInt16LE(8);
    } else if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
      info.format = 'webp';
      const kind = buf.toString('latin1', 12, 16);
      if (kind === 'VP8X' && buf.length >= 30) {
        info.width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        info.height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      } else if (kind === 'VP8L' && buf.length >= 25) {
        const b = buf.readUInt32LE(21);
        info.width = 1 + (b & 0x3fff); info.height = 1 + ((b >> 14) & 0x3fff);
      } else if (kind === 'VP8 ' && buf.length >= 30) {
        info.width = buf.readUInt16LE(26) & 0x3fff; info.height = buf.readUInt16LE(28) & 0x3fff;
      }
    } else if (buf[0] === 0x42 && buf[1] === 0x4d) { // BMP
      info.format = 'bmp';
      if (buf.length >= 26) { info.width = Math.abs(buf.readInt32LE(18)); info.height = Math.abs(buf.readInt32LE(22)); }
    } else if (buf.toString('latin1', 0, 4) === '%PDF') {
      info.format = 'pdf';
    }
  } catch {}
  // တည်းဖြတ်ဆော့ဖ်ဝဲ လက္ခဏာ (ဖိုင် metadata စာသားထဲ ရှာသည်)
  try {
    const head = buf.subarray(0, Math.min(buf.length, 512 * 1024)).toString('latin1');
    const m = head.match(/(Adobe Photoshop|Photoshop|GIMP|Canva|Picsart|Snapseed|Lightroom|Paint\.NET|Photopea|Pixlr)/i);
    if (m) info.editingSoftware = m[1];
    const prod = head.match(/\/Producer\s*\(([^)]{1,80})\)/);
    if (prod && info.format === 'pdf') info.editingSoftware = info.editingSoftware || ('PDF Producer: ' + prod[1]);
  } catch {}
  return info;
}

async function checkReceiptHeuristic(p) {
  const checks = [];
  let score = 100;
  const add = (label, status, detail, deduct = 0) => {
    checks.push({ label, status, detail });
    score -= deduct;
  };
  const expected = PAYMENT_ACCOUNTS[p.method] || {};
  const otherMethod = p.method === 'wavepay' ? 'kbzpay' : 'wavepay';
  const other = PAYMENT_ACCOUNTS[otherMethod] || {};
  const meta = { receiptName: p.receipt_name || p.receipt_file || null, receiptMime: p.receipt_mime || null,
    fileSize: null, format: null, width: null, height: null, exif: false, exifSoftware: null, exifDateTime: null };

  // 1) ဖိုင်ရှိမရှိ + metadata + hash (local disk သို့မဟုတ် Supabase Storage မှ ဖတ်သည်)
  let buf = null;
  if (!p.receipt_file) {
    add('ပြေစာဖိုင်', 'bad', 'Server တွင် ပြေစာဖိုင် မတွေ့ပါ။ စစ်ဆေး၍ မရပါ။', 60);
  } else {
    try {
      const got = await getStoredBuffer(p.receipt_file);
      buf = got.buf;
      meta.fileSize = buf.length;
      if (got.mtimeMs) meta.fileModifiedAt = got.mtimeMs;
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      meta.sha256 = hash;
      if (p.receipt_hash && p.receipt_hash !== hash)
        add('ဖိုင် Hash (SHA-256)', 'bad', 'တင်သွင်းစဉ်က hash နှင့် ယခု ဖိုင် hash မတူပါ။ ဖိုင် ပြောင်းလဲထားနိုင်ပါသည်။', 40);
      else
        add('ဖိုင် Hash (SHA-256)', 'ok', 'တင်သွင်းစဉ်က hash နှင့် ကိုက်ညီပါသည်။');
      // ထပ်နေသော ပြေစာ
      const dups = db.prepare('SELECT id,user_id,status,created_at FROM payments WHERE receipt_hash=? AND id<>?')
        .all(p.receipt_hash || hash, p.id);
      if (dups.length) {
        const serious = dups.some(d => d.status !== 'rejected');
        add('ပြေစာ ထပ်သုံးမှု', 'bad',
          `ဒီပြေစာဖိုင်အတိအကျကို အခြားငွေပေးချေမှု ${dups.length} ခု (ID: ${dups.map(d => '#' + d.id).join(', ')}) တွင် သုံးထားပါသည်။`,
          serious ? 50 : 25);
      } else {
        add('ပြေစာ ထပ်သုံးမှု', 'ok', 'ဒီပြေစာဖိုင်ကို အခြားငွေပေးချေမှုတွင် သုံးထားခြင်း မတွေ့ပါ။');
      }
      if (buf.length < 3000) add('ဖိုင်အရွယ်', 'bad', `ဖိုင်အရွယ် အလွန်သေးပါသည် (${buf.length} bytes)။ Screenshot အစစ် မဖြစ်နိုင်ပါ။`, 20);
      else if (buf.length < 10000) add('ဖိုင်အရွယ်', 'warn', `ဖိုင်အရွယ် သေးပါသည် (${(buf.length / 1024).toFixed(1)} KB)။ ဖိချုံ့ထားခြင်း/ဖြတ်ထားခြင်း ဖြစ်နိုင်ပါသည်။`, 10);
      else if (buf.length > 15 * 1024 * 1024) add('ဖိုင်အရွယ်', 'warn', `ဖိုင်အရွယ် ကြီးပါသည် (${(buf.length / 1048576).toFixed(1)} MB)။`, 5);
      else add('ဖိုင်အရွယ်', 'ok', `ဖိုင်အရွယ် ${(buf.length / 1024).toFixed(1)} KB — ပုံမှန်အတိုင်းအတာ ဖြစ်ပါသည်။`);
    } catch (e) {
      buf = null;
      add('ပြေစာဖိုင်', 'bad', 'Server တွင် ပြေစာဖိုင် မတွေ့ပါ။ စစ်ဆေး၍ မရပါ။', 60);
    }
  }

  // 2) ပုံအမျိုးအစား / အရွယ်အစား / EXIF
  const img = buf ? imageInfo(buf) : { format: null };
  meta.format = img.format; meta.width = img.width || null; meta.height = img.height || null;
  meta.exif = !!img.exif; meta.exifSoftware = img.exifSoftware || null; meta.exifDateTime = img.exifDateTime || null;
  const ext = path.extname(p.receipt_name || p.receipt_file || '').toLowerCase().replace('.', '');
  const extNorm = ext === 'jpg' ? 'jpeg' : ext;
  if (buf && !img.format) {
    add('ဖိုင်အမျိုးအစား', 'warn', 'ပုံ/PDF အမျိုးအစား အဖြစ် မှတ်မိ၍ မရပါ။ မျက်မြင် စစ်ဆေးရန် လိုပါသည်။', 10);
  } else if (buf && extNorm && ['jpeg', 'png', 'gif', 'webp', 'bmp', 'pdf'].includes(extNorm) && extNorm !== img.format) {
    add('ဖိုင်အမျိုးအစား', 'bad', `ဖိုင်အမည် extension (.${ext}) နှင့် အမှန်တကယ် အမျိုးအစား (${img.format}) မတူပါ။ အမည်ပြောင်းထားနိုင်ပါသည်။`, 30);
  } else if (buf) {
    add('ဖိုင်အမျိုးအစား', 'ok', `အမှန်တကယ် အမျိုးအစား: ${String(img.format).toUpperCase()} — extension နှင့် ကိုက်ညီပါသည်။`);
  }
  if (img.width && img.height) {
    const ratio = img.width / img.height;
    if (img.width < 300 || img.height < 300)
      add('ပုံအရွယ်အစား (pixel)', 'bad', `ပုံ ${img.width}×${img.height}px — အလွန်သေးပါသည်။ ဖြတ်ထားခြင်း/အရည်အသွေးနိမ့် ပုံဖြစ်နိုင်ပါသည်။`, 20);
    else if (ratio > 3 || ratio < 0.2)
      add('ပုံအရွယ်အစား (pixel)', 'warn', `ပုံ ${img.width}×${img.height}px — အချိုးအစား ပုံမှန်မဟုတ်ပါ။ ဖြတ်ထားနိုင်ပါသည်။`, 10);
    else
      add('ပုံအရွယ်အစား (pixel)', 'ok', `ပုံ ${img.width}×${img.height}px — ဖုန်း screenshot အချိုးအစားနှင့် နီးစပ်ပါသည်။`);
  } else if (buf && img.format !== 'pdf') {
    add('ပုံအရွယ်အစား (pixel)', 'unknown', 'ပုံအရွယ်အစားကို ဖတ်၍ မရပါ။');
  }
  if (img.editingSoftware || img.exifSoftware) {
    add('တည်းဖြတ်ဆော့ဖ်ဝဲ လက္ခဏာ', 'bad',
      `ဖိုင် metadata ထဲတွင် «${img.exifSoftware || img.editingSoftware}» တွေ့ပါသည်။ ပုံကို တည်းဖြတ်ထားနိုင်ပါသည်။`, 25);
  } else if (buf) {
    add('တည်းဖြတ်ဆော့ဖ်ဝဲ လက္ခဏာ', 'ok', 'Photoshop/Canva စသည့် တည်းဖြတ်ဆော့ဖ်ဝဲ လက္ခဏာ မတွေ့ပါ။');
  }
  if (img.exif) {
    add('EXIF အချက်အလက်', img.exifDateTime ? 'ok' : 'unknown',
      'EXIF ပါပါသည်။' + (img.exifDateTime ? ` ရိုက်ကူးချိန်: ${img.exifDateTime}` : ''));
  } else if (buf && img.format && img.format !== 'pdf') {
    add('EXIF အချက်အလက်', 'unknown', 'EXIF မပါပါ။ ဖုန်း screenshot များတွင် ပုံမှန်အားဖြင့် EXIF မပါတတ်သဖြင့် သံသယဖြစ်စရာ မဟုတ်ပါ။');
  }
  if (/edit|fake|template|sample|receipt.?maker/i.test(p.receipt_name || ''))
    add('ဖိုင်အမည်', 'warn', `ဖိုင်အမည် «${p.receipt_name}» တွင် သံသယဖြစ်ဖွယ် စကားလုံး ပါပါသည်။`, 15);

  // 3) OCR စာသား စစ်ဆေးချက် (သိမ်းထားသော OCR; မရှိလျှင် ထပ်မံ ကြိုးစားသည်)
  let ocr = p.ocr_text || '';
  if (!ocr && buf && img.format && img.format !== 'pdf') {
    const ocrTmp = path.join(UPLOAD_DIR, '.ocr-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + (ext ? '.' + ext : ''));
    try { fs.writeFileSync(ocrTmp, buf); ocr = await ocrReceipt(ocrTmp); } catch {}
    fs.rmSync(ocrTmp, { force: true });
    if (ocr) db.prepare('UPDATE payments SET ocr_text=? WHERE id=?').run(ocr.slice(0, 2000), p.id);
  }
  const ocrEn = mmDigitsToEn(ocr);
  const flat = ocrEn.replace(/[\s,]/g, '').toLowerCase();
  const digitsOnly = ocrEn.replace(/\D/g, '');
  if (!ocr.trim()) {
    add('OCR စာသား', 'unknown', 'OCR ဖြင့် စာသား ဖတ်၍ မရပါ (ပုံမှိန်ခြင်း သို့မဟုတ် OCR မရရှိနိုင်ခြင်း)။ ပမာဏ/အကောင့်ကို မျက်မြင် စစ်ဆေးပါ။', 5);
  } else {
    // ပမာဏ
    if (/(^|\D)5000(\.00)?(\D|$)/.test(ocrEn.replace(/,/g, '')) || flat.includes('5000'))
      add('ပမာဏ (OCR)', 'ok', `OCR တွင် ${PRICE_MMK.toLocaleString()} MMK တွေ့ပါသည်။`);
    else
      add('ပမာဏ (OCR)', 'bad', `OCR စာသားထဲတွင် ${PRICE_MMK.toLocaleString()} မတွေ့ပါ။ ပမာဏ မှားနေနိုင်ပါသည်။`, 25);
    // အကောင့်အမည်
    if (flat.includes('nayzinlatt'))
      add('အကောင့်အမည် (OCR)', 'ok', 'OCR တွင် «Nay Zin Latt» တွေ့ပါသည်။');
    else
      add('အကောင့်အမည် (OCR)', 'bad', 'OCR စာသားထဲတွင် «Nay Zin Latt» မတွေ့ပါ။ အခြားသူထံ လွှဲထားနိုင်ပါသည်။', 20);
    // အကောင့်နံပါတ်
    if (expected.number && digitsOnly.includes(expected.number))
      add('အကောင့်နံပါတ် (OCR)', 'ok', `OCR တွင် ${expected.label} နံပါတ် ${expected.number} တွေ့ပါသည်။`);
    else if (other.number && digitsOnly.includes(other.number))
      add('အကောင့်နံပါတ် (OCR)', 'bad', `OCR တွင် ရွေးထားသော ${expected.label} နံပါတ်အစား ${other.label} နံပါတ် ${other.number} တွေ့ပါသည်။ နည်းလမ်း မှားရွေးထားနိုင်ပါသည်။`, 20);
    else
      add('အကောင့်နံပါတ် (OCR)', 'warn', 'OCR တွင် အကောင့်နံပါတ် အပြည့်အစုံ မတွေ့ပါ။ Screenshot တွင် နံပါတ် ဖုံးထားတတ်သဖြင့် မျက်မြင် စစ်ဆေးပါ။', 10);
    // နည်းလမ်း keyword
    const hasWave = /wave\s?pay|wave money/i.test(ocrEn);
    const hasKbz = /kbz\s?pay|kbzpay/i.test(ocrEn);
    if ((p.method === 'wavepay' && hasWave) || (p.method === 'kbzpay' && hasKbz))
      add('ငွေပေးချေနည်းလမ်း (OCR)', 'ok', `OCR တွင် ${expected.label} လက္ခဏာ တွေ့ပါသည်။`);
    else if ((p.method === 'wavepay' && hasKbz && !hasWave) || (p.method === 'kbzpay' && hasWave && !hasKbz))
      add('ငွေပေးချေနည်းလမ်း (OCR)', 'bad', `OCR တွင် ${other.label} လက္ခဏာသာ တွေ့ပြီး ရွေးထားသည်မှာ ${expected.label} ဖြစ်နေပါသည်။`, 15);
    else
      add('ငွေပေးချေနည်းလမ်း (OCR)', 'unknown', 'OCR တွင် WavePay/KBZPay စာသား ရှင်းရှင်းလင်းလင်း မတွေ့ပါ။', 5);
    // အောင်မြင်/မအောင်မြင်
    if (/fail|unsuccessful|cancel|pending|declined/i.test(ocrEn))
      add('လွှဲပြောင်းမှု အခြေအနေ (OCR)', 'bad', 'OCR တွင် မအောင်မြင်/ပယ်ဖျက်/စောင့်ဆိုင်း (fail/cancel/pending) စာသား တွေ့ပါသည်။', 30);
    else if (/success|successful|completed|အောင်မြင်/i.test(ocrEn))
      add('လွှဲပြောင်းမှု အခြေအနေ (OCR)', 'ok', 'OCR တွင် အောင်မြင်ကြောင်း (success/completed) စာသား တွေ့ပါသည်။');
    else
      add('လွှဲပြောင်းမှု အခြေအနေ (OCR)', 'unknown', 'OCR တွင် အောင်မြင်ကြောင်း စာသား မတွေ့ပါ။ မျက်မြင် စစ်ဆေးပါ။');
    // ရက်စွဲ
    const dm = ocrEn.match(/(20\d\d)[-\/](0?[1-9]|1[0-2])[-\/]([0-3]?\d)/) ||
               ocrEn.match(/([0-3]?\d)[-\/](0?[1-9]|1[0-2])[-\/](20\d\d)/);
    if (dm) {
      const ymd = dm[1].length === 4 ? [dm[1], dm[2], dm[3]] : [dm[3], dm[2], dm[1]];
      const t = Date.parse(`${ymd[0]}-${String(ymd[1]).padStart(2, '0')}-${String(ymd[2]).padStart(2, '0')}`);
      if (!Number.isNaN(t)) {
        const diffDays = (p.created_at - t) / 864e5;
        if (diffDays > 30) add('ပြေစာ ရက်စွဲ (OCR)', 'warn', `ပြေစာရက်စွဲ ${ymd.join('-')} သည် တင်သွင်းချိန်ထက် ${Math.floor(diffDays)} ရက် စောနေပါသည်။ ပြေစာဟောင်း ပြန်သုံးနိုင်ပါသည်။`, 10);
        else if (diffDays < -1) add('ပြေစာ ရက်စွဲ (OCR)', 'warn', `ပြေစာရက်စွဲ ${ymd.join('-')} သည် အနာဂတ် ရက်စွဲ ဖြစ်နေပါသည်။`, 10);
        else add('ပြေစာ ရက်စွဲ (OCR)', 'ok', `ပြေစာရက်စွဲ ${ymd.join('-')} — တင်သွင်းချိန်နှင့် နီးစပ်ပါသည်။`);
      }
    }
    // Transaction ID ထပ်နေမှု
    const txnIds = [...new Set((ocrEn.match(/\d{10,}/g) || []).filter(x => x !== expected.number && x !== other.number))];
    let txnDup = null;
    for (const tid of txnIds) {
      const row = db.prepare('SELECT id FROM payments WHERE id<>? AND ocr_text LIKE ?').get(p.id, '%' + tid + '%');
      if (row) { txnDup = { tid, id: row.id }; break; }
    }
    if (txnDup)
      add('Transaction ID ထပ်နေမှု', 'bad', `Transaction နံပါတ် ${txnDup.tid} ကို အခြားငွေပေးချေမှု #${txnDup.id} တွင်လည်း တွေ့ပါသည်။`, 40);
    else if (txnIds.length)
      add('Transaction ID ထပ်နေမှု', 'ok', 'Transaction နံပါတ် ထပ်နေခြင်း မတွေ့ပါ။');
  }

  // 4) ပမာဏ field + အသုံးပြုသူ မှတ်တမ်း
  if (p.amount !== PRICE_MMK)
    add('မှတ်တမ်း ပမာဏ', 'bad', `မှတ်တမ်းပါ ပမာဏ ${p.amount} MMK သည် ${PRICE_MMK} MMK မဟုတ်ပါ။`, 30);
  const userPays = db.prepare('SELECT status,created_at FROM payments WHERE user_id=? AND id<>?').all(p.user_id, p.id);
  const rejected = userPays.filter(x => x.status === 'rejected').length;
  const recent = userPays.filter(x => p.created_at - x.created_at < 864e5 && x.created_at <= p.created_at).length;
  if (rejected >= 2) add('အသုံးပြုသူ မှတ်တမ်း', 'warn', `ဒီအသုံးပြုသူတွင် ပယ်ချခံရသော ငွေပေးချေမှု ${rejected} ခု ရှိပါသည်။`, 10);
  if (recent >= 3) add('အသုံးပြုသူ မှတ်တမ်း', 'warn', `၂၄ နာရီအတွင်း ငွေပေးချေမှု ${recent + 1} ခု တင်ထားပါသည်။`, 10);
  if (rejected < 2 && recent < 3) add('အသုံးပြုသူ မှတ်တမ်း', 'ok', 'သံသယဖြစ်ဖွယ် မှတ်တမ်း မတွေ့ပါ။');

  score = Math.max(0, Math.min(100, score));
  const verdict = score >= 80 ? 'likely_genuine' : score >= 55 ? 'review_carefully' : 'suspicious';
  const verdictLabel = verdict === 'likely_genuine' ? '✅ မှန်ကန်နိုင်ခြေ မြင့်ပါသည်'
    : verdict === 'review_carefully' ? '⚠️ သေချာစွာ မျက်မြင် စစ်ဆေးပါ'
    : '❌ သံသယဖြစ်ဖွယ် — အတည်မပြုမီ သေချာစစ်ဆေးပါ';
  const reasons = checks.filter(c => c.status === 'bad' || c.status === 'warn').map(c => c.label + ': ' + c.detail);
  return {
    paymentId: p.id, score, trustScore: score, riskScore: 100 - score,
    verdict, verdictLabel,
    summary: reasons.length ? reasons.join(' ') : 'စစ်ဆေးချက်အားလုံး ကိုက်ညီပါသည်။',
    checks, reasons, metadata: meta,
    ocrTextPreview: ocr ? ocr.slice(0, 600) : '',
    disclaimer: 'ဤရလဒ်သည် External AI မဟုတ်ဘဲ စည်းမျဉ်းအခြေပြု အလိုအလျောက် (heuristic) စစ်ဆေးချက်သာ ဖြစ်ပါသည်။ နောက်ဆုံး ဆုံးဖြတ်ချက်မချမီ ပြေစာကို မျက်မြင် စစ်ဆေးပါ။',
    checkedAt: now(),
  };
}
app.post('/api/admin/payments/:id/check', requireAdmin, async (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id=?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'ငွေပေးချေမှု မတွေ့ပါ။' });
  try { res.json(await checkReceiptHeuristic(p)); }
  catch (e) { console.error(e); res.status(500).json({ error: 'စစ်ဆေးမှု မအောင်မြင်ပါ။ ထပ်ကြိုးစားပါ။' }); }
});
app.get('/api/admin/payments/:id/check', requireAdmin, async (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id=?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'ငွေပေးချေမှု မတွေ့ပါ။' });
  try { res.json(await checkReceiptHeuristic(p)); }
  catch (e) { console.error(e); res.status(500).json({ error: 'စစ်ဆေးမှု မအောင်မြင်ပါ။ ထပ်ကြိုးစားပါ။' }); }
});

app.get('/api/admin/stats', requireAdmin, (req, res) => {
  const one = q => db.prepare(q).get().c;
  res.json({
    users: one('SELECT COUNT(*) c FROM users WHERE is_admin=0'),
    books: one('SELECT COUNT(*) c FROM books'),
    downloads: one('SELECT COUNT(*) c FROM download_events'),
    paidUsers: db.prepare('SELECT COUNT(*) c FROM users WHERE unlock_until>? AND is_admin=0').get(now()).c,
    trialUsers: db.prepare('SELECT COUNT(*) c FROM users WHERE created_at>? AND is_admin=0').get(now() - TRIAL_MS).c,
    pendingPayments: one("SELECT COUNT(*) c FROM payments WHERE status='pending'"),
    totalIncome: db.prepare("SELECT COALESCE(SUM(amount),0) c FROM payments WHERE status='approved'").get().c,
    perBook: db.prepare('SELECT id,title,category,downloads FROM books ORDER BY downloads DESC LIMIT 50').all(),
  });
});
app.get('/api/health', (req, res) => res.json({
  ok: true, app: 'သုတစာပေ',
  storage: SUPABASE_ENABLED ? 'supabase' : 'local',
  dbBackup: DB_BACKUP_ENABLED,
}));
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE')
    return res.status(413).json({ error: 'ဖိုင်အရွယ် 200MB ထက် ကျော်နေပါသည်။ ဖိုင်ကို ချုံ့ပြီး သို့မဟုတ် အပိုင်းခွဲပြီး တင်ပါ။ (MP3 အသံဖိုင်ဖြစ်လျှင် 50MB ထက်ကြီးသော်လည်း 200MB အထိ အလိုအလျောက် အပိုင်းခွဲ၍ တင်ပေးပါသည်။)' });
  if (err && err.expose)
    return res.status(err.status || 400).json({ error: err.message });
  console.error(err);
  if (!res.headersSent) res.status(500).json({ error: 'Server အမှား ဖြစ်သွားပါသည်။ ထပ်ကြိုးစားပါ။' });
});

// One-time migration: legacy rows pointing at bare local filenames are uploaded to
// Supabase (books/…, receipts/…) and their DB values updated to object keys.
// Runs in the background; local copies are served until each file is migrated.
async function migrateLocalFilesToSupabase() {
  if (!SUPABASE_ENABLED) return;
  const jobs = [];
  for (const col of ['audio_file', 'pdf_file', 'cover_file'])
    for (const r of db.prepare(`SELECT id, ${col} AS v FROM books WHERE ${col} IS NOT NULL`).all())
      jobs.push({ table: 'books', col, id: r.id, value: r.v, prefix: 'books' });
  for (const r of db.prepare('SELECT id, receipt_file AS v FROM payments WHERE receipt_file IS NOT NULL').all())
    jobs.push({ table: 'payments', col: 'receipt_file', id: r.id, value: r.v, prefix: 'receipts' });
  let migrated = 0;
  for (const j of jobs) {
    if (!j.value || parseStoredParts(j.value) || String(j.value).includes('/')) continue;
    const local = path.join(UPLOAD_DIR, path.basename(j.value));
    if (!fs.existsSync(local)) continue;
    try {
      const size = fs.statSync(local).size;
      // ယခင် local ထဲရှိ ကြီးသော အသံဖိုင်ကိုလည်း အပိုင်းခွဲ၍ ရွှေ့သည်။
      const key = (j.col === 'audio_file' && size > SUPABASE_SINGLE_MAX_BYTES)
        ? await uploadAudioInParts(local, path.basename(j.value), j.prefix, size, mimeFor(j.value))
        : j.prefix + '/' + path.basename(j.value);
      if (!parseStoredParts(key)) await supabaseUpload(key, local, mimeFor(j.value));
      db.prepare(`UPDATE ${j.table} SET ${j.col}=? WHERE id=?`).run(key, j.id);
      fs.unlink(local, () => {});
      migrated++;
    } catch (e) { console.warn('Legacy file migration failed for', j.value, '-', e.message); }
  }
  if (migrated) console.log('Migrated', migrated, 'legacy local file(s) to Supabase Storage.');
}

async function start() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  console.log(SUPABASE_ENABLED
    ? 'Storage: Supabase bucket "' + SUPABASE_BUCKET + '" (stream mode: ' + SUPABASE_STREAM_MODE + ')'
    : 'Storage: local disk (' + UPLOAD_DIR + ')');
  await ensureSupabaseBucket();
  await restoreDbIfNeeded(); // before opening the DB
  openDb();
  if (DB_BACKUP_ENABLED) {
    if (DB_BACKUP_INTERVAL_MS > 0) {
      const t = setInterval(() => backupDb('periodic'), DB_BACKUP_INTERVAL_MS);
      if (t.unref) t.unref();
    }
    markDbDirty(); // initial backup of the fresh/restored/current DB
    let shuttingDown = false;
    for (const sig of ['SIGTERM', 'SIGINT']) {
      process.on(sig, async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(sig + ' received; backing up DB to Supabase before exit...');
        await Promise.race([backupDb('shutdown'), new Promise(r => setTimeout(r, 10000))]);
        process.exit(0);
      });
    }
  }
  migrateLocalFilesToSupabase().catch(e => console.warn('Legacy migration error:', e.message));
  app.listen(PORT, () => console.log('သုတစာပေ server listening on port', PORT));
}
start().catch(e => { console.error('Failed to start:', e); process.exit(1); });
