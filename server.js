'use strict';
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@thutasarpay.local').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me-admin';
const PRICE_MMK = 5000;
const PAYMENT_ACCOUNTS = {
  wavepay: { label: 'WavePay', number: '09768622544', name: 'Nay Zin Latt' },
  kbzpay: { label: 'KBZPay', number: '09691875044', name: 'Nay Zin Latt' },
};
const PAID_CATEGORIES = ['သရဲ/တစ္ဆေအသံဇာတ်လမ်း', 'ရုပ်ပြစာပေ'];
const CATEGORIES = [...PAID_CATEGORIES, 'ဝတ္ထုစာပေ', 'အခြားအသံဇာတ်လမ်း'];

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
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
function publicUser(u) {
  return { id: u.id, name: u.name, loginId: u.login_id, isAdmin: !!u.is_admin,
    unlockUntil: u.unlock_until, unlocked: u.is_admin === 1 || u.unlock_until > now() };
}
// seed admin
(function seedAdmin() {
  const existing = db.prepare('SELECT * FROM users WHERE login_id=?').get(ADMIN_EMAIL);
  if (!existing) {
    db.prepare('INSERT INTO users(name,login_id,pass_hash,is_admin,unlock_until,created_at) VALUES(?,?,?,?,?,?)')
      .run('Admin', ADMIN_EMAIL, hashPassword(ADMIN_PASSWORD), 1, now() + 100 * 365 * 864e5, now());
    console.log('Admin account created:', ADMIN_EMAIL);
  }
})();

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
  const unlocked = !b.paid || (user && (user.is_admin || user.unlock_until > now()));
  return { id: b.id, title: b.title, author: b.author, chapter: b.chapter,
    description: b.description, category: b.category, paid: !!b.paid, locked: !unlocked,
    hasAudio: !!b.audio_file, hasPdf: !!b.pdf_file,
    coverUrl: b.cover_file ? '/api/books/' + b.id + '/cover' : null,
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
app.post('/api/admin/books', requireAdmin, bookUpload, (req, res) => {
  const { title, author, chapter, description, category } = req.body;
  if (!title || !CATEGORIES.includes(category))
    return res.status(400).json({ error: 'စာအုပ်အမည်နှင့် ကဏ္ဍ လိုအပ်ပါသည်။' });
  const paid = req.body.paid !== undefined ? (req.body.paid === '1' || req.body.paid === 'true' ? 1 : 0)
    : (PAID_CATEGORIES.includes(category) ? 1 : 0);
  const f = req.files || {};
  const info = db.prepare(`INSERT INTO books(title,author,chapter,description,category,paid,
    audio_file,audio_name,pdf_file,pdf_name,cover_file,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(title, author || '', chapter || '', description || '', category, paid,
      f.audio ? f.audio[0].filename : null, f.audio ? f.audio[0].originalname : null,
      f.pdf ? f.pdf[0].filename : null, f.pdf ? f.pdf[0].originalname : null,
      f.cover ? f.cover[0].filename : null, now());
  const b = db.prepare('SELECT * FROM books WHERE id=?').get(info.lastInsertRowid);
  res.json({ book: bookRow(b, req.user) });
});
app.put('/api/admin/books/:id', requireAdmin, bookUpload, (req, res) => {
  const b = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!b) return res.status(404).json({ error: 'စာအုပ် မတွေ့ပါ။' });
  const f = req.files || {};
  const paid = req.body.paid !== undefined ? (req.body.paid === '1' || req.body.paid === 'true' ? 1 : 0) : b.paid;
  db.prepare(`UPDATE books SET title=?,author=?,chapter=?,description=?,category=?,paid=?,
    audio_file=?,audio_name=?,pdf_file=?,pdf_name=?,cover_file=? WHERE id=?`)
    .run(req.body.title || b.title, req.body.author ?? b.author, req.body.chapter ?? b.chapter,
      req.body.description ?? b.description, req.body.category || b.category, paid,
      f.audio ? f.audio[0].filename : b.audio_file, f.audio ? f.audio[0].originalname : b.audio_name,
      f.pdf ? f.pdf[0].filename : b.pdf_file, f.pdf ? f.pdf[0].originalname : b.pdf_name,
      f.cover ? f.cover[0].filename : b.cover_file, b.id);
  res.json({ book: bookRow(db.prepare('SELECT * FROM books WHERE id=?').get(b.id), req.user) });
});
app.delete('/api/admin/books/:id', requireAdmin, (req, res) => {
  const b = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!b) return res.status(404).json({ error: 'စာအုပ် မတွေ့ပါ။' });
  for (const f of [b.audio_file, b.pdf_file, b.cover_file])
    if (f) fs.unlink(path.join(UPLOAD_DIR, f), () => {});
  db.prepare('DELETE FROM books WHERE id=?').run(b.id);
  db.prepare('DELETE FROM library WHERE book_id=?').run(b.id);
  res.json({ ok: true });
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
function streamFile(req, res, filename, downloadName, storedMime) {
  const filePath = path.join(UPLOAD_DIR, path.basename(filename));
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'ဖိုင် မတွေ့ပါ။' });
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
    let start = m[1] ? parseInt(m[1], 10) : 0;
    let end = m[2] ? parseInt(m[2], 10) : stat.size - 1;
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
app.get('/api/books/:id/cover', (req, res) => {
  const b = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!b || !b.cover_file) return res.status(404).end();
  streamFile(req, res, b.cover_file);
});
app.get('/api/books/:id/:kind(audio|pdf)', (req, res) => {
  const b = db.prepare('SELECT * FROM books WHERE id=?').get(req.params.id);
  if (!b) return res.status(404).json({ error: 'စာအုပ် မတွေ့ပါ။' });
  const file = req.params.kind === 'audio' ? b.audio_file : b.pdf_file;
  if (!file) return res.status(404).json({ error: 'ဖိုင် မရှိပါ။' });
  if (b.paid && !(req.user && (req.user.is_admin || req.user.unlock_until > now())))
    return res.status(403).json({ error: 'ဒီကဏ္ဍကို Unlock လုပ်ရန် လိုအပ်ပါသည်။' });
  if (!req.headers.range || /^bytes=0-/.test(req.headers.range)) {
    db.prepare('UPDATE books SET downloads=downloads+1 WHERE id=?').run(b.id);
    db.prepare('INSERT INTO download_events(user_id,book_id,kind,created_at) VALUES(?,?,?,?)')
      .run(req.user ? req.user.id : null, b.id, req.params.kind, now());
    if (req.user) db.prepare(`INSERT INTO library(user_id,book_id,last_at) VALUES(?,?,?)
      ON CONFLICT(user_id,book_id) DO UPDATE SET last_at=excluded.last_at`).run(req.user.id, b.id, now());
  }
  streamFile(req, res, file, req.params.kind === 'audio' ? b.audio_name : b.pdf_name);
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
app.post('/api/payments', requireAuth, upload.single('receipt'), async (req, res) => {
  const method = req.body.method;
  if (!PAYMENT_ACCOUNTS[method]) return res.status(400).json({ error: 'WavePay သို့မဟုတ် KBZPay ရွေးပါ။' });
  if (!req.file) return res.status(400).json({ error: 'ပြေစာဖိုင် တင်ပေးပါ။' });
  const buf = fs.readFileSync(req.file.path);
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const dup = db.prepare("SELECT id FROM payments WHERE receipt_hash=? AND status!='rejected'").get(hash);
  if (dup) return res.status(409).json({ error: 'ဒီပြေစာကို သုံးပြီးသားပါ။ ပြေစာအသစ် တင်ပေးပါ။' });
  const isImage = /^image\//.test(req.file.mimetype || '') || /\.(jpe?g|png|webp|gif|bmp)$/i.test(req.file.originalname || '');
  const text = isImage ? await ocrReceipt(req.file.path) : '';
  const flat = text.replace(/[\s,]/g, '').toLowerCase();
  const nameOk = flat.includes('nayzinlatt');
  const amountOk = flat.includes('5000');
  let status = 'pending', note = 'ပိုင်ရှင် စစ်ဆေးရန် စောင့်ဆိုင်းနေပါသည်။';
  const info = db.prepare(`INSERT INTO payments(user_id,method,amount,receipt_file,receipt_hash,ocr_text,status,note,created_at,receipt_name,receipt_mime)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(req.user.id, method, PRICE_MMK, req.file.filename, hash, text.slice(0, 2000), status, note, now(),
      req.file.originalname || req.file.filename, req.file.mimetype || mimeFor(req.file.filename));
  if (nameOk && amountOk) {
    status = 'approved'; note = 'အလိုအလျောက် စစ်ဆေးအောင်မြင်ပါသည်။';
    db.prepare('UPDATE payments SET status=?,note=?,reviewed_at=? WHERE id=?').run(status, note, now(), info.lastInsertRowid);
    grantMonth(req.user.id);
  }
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  res.json({ status, note, user: publicUser(user) });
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
app.get('/api/admin/payments/:id/receipt', requireAdmin, (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id=?').get(req.params.id);
  if (!p || !p.receipt_file) return res.status(404).end();
  streamFile(req, res, p.receipt_file, p.receipt_name || p.receipt_file, p.receipt_mime);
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
app.get('/api/admin/stats', requireAdmin, (req, res) => {
  const one = q => db.prepare(q).get().c;
  res.json({
    users: one('SELECT COUNT(*) c FROM users WHERE is_admin=0'),
    books: one('SELECT COUNT(*) c FROM books'),
    downloads: one('SELECT COUNT(*) c FROM download_events'),
    paidUsers: db.prepare('SELECT COUNT(*) c FROM users WHERE unlock_until>? AND is_admin=0').get(now()).c,
    pendingPayments: one("SELECT COUNT(*) c FROM payments WHERE status='pending'"),
    totalIncome: db.prepare("SELECT COALESCE(SUM(amount),0) c FROM payments WHERE status='approved'").get().c,
    perBook: db.prepare('SELECT id,title,category,downloads FROM books ORDER BY downloads DESC LIMIT 50').all(),
  });
});
app.get('/api/health', (req, res) => res.json({ ok: true, app: 'သုတစာပေ' }));
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE')
    return res.status(413).json({ error: 'ဖိုင်အရွယ် 200MB ထက် ကျော်နေပါသည်။' });
  console.error(err);
  res.status(500).json({ error: 'Server အမှား ဖြစ်သွားပါသည်။ ထပ်ကြိုးစားပါ။' });
});
app.listen(PORT, () => console.log('သုတစာပေ server listening on port', PORT));
