const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const app = express();
const PORT = process.env.PORT || 3000;

// ---------- 目录 ----------
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- 数据库 ----------
const db = new Database(path.join(DATA_DIR, 'app.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',   -- admin / member
  display_name TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no TEXT NOT NULL,
  issue_type TEXT NOT NULL,              -- 拦截 / 其他
  amount REAL,
  images TEXT DEFAULT '[]',             -- JSON 数组：文件名列表
  remark TEXT,
  created_by TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);
`);

// ---------- 初始化管理员 ----------
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
const adminExists = db.prepare("SELECT id FROM users WHERE role='admin' LIMIT 1").get();
if (!adminExists) {
  const hash = bcrypt.hashSync(ADMIN_PASS, 10);
  db.prepare("INSERT INTO users (username, password_hash, role, display_name) VALUES (?,?,?,?)")
    .run(ADMIN_USER, hash, 'admin', '管理员');
  console.log(`已创建管理员账号：${ADMIN_USER} / ${ADMIN_PASS}（请尽快修改）`);
}

// ---------- 中间件 ----------
app.use(cors({ credentials: true, origin: true }));
app.use(express.json({ limit: '5mb' }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'issue-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 24 * 7, sameSite: 'lax' }
}));
app.use('/uploads', express.static(UPLOAD_DIR));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- 图片上传 ----------
const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, Date.now() + '-' + Math.random().toString(36).slice(2, 8) + ext);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024, files: 6 },
  fileFilter: (req, file, cb) => {
    if (/^image\//.test(file.mimetype)) cb(null, true);
    else cb(new Error('只允许图片文件'));
  }
});

// ---------- 鉴权中间件 ----------
function requireLogin(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: '未登录' });
  next();
}
function requireAdmin(req, res, next) {
  if (!req.session.user || req.session.user.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' });
  next();
}

// ---------- 认证接口 ----------
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE username=?').get(username);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: '账号或密码错误' });
  }
  req.session.user = { id: user.id, username: user.username, role: user.role, display_name: user.display_name };
  res.json({ user: req.session.user });});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  res.json({ user: req.session.user || null });
});

// 管理员：创建成员账号
app.post('/api/users', requireAdmin, (req, res) => {
  const { username, password, display_name } = req.body;
  if (!username || !password) return res.status(400).json({ error: '账号和密码必填' });
  const hash = bcrypt.hashSync(password, 10);
  try {
    const info = db.prepare("INSERT INTO users (username, password_hash, role, display_name) VALUES (?,?,?,?)")
      .run(username, hash, 'member', display_name || username);
    res.json({ id: info.lastInsertRowid });
  } catch (e) {
    res.status(400).json({ error: '账号已存在' });
  }
});

app.get('/api/users', requireAdmin, (req, res) => {
  const rows = db.prepare("SELECT id, username, role, display_name, created_at FROM users ORDER BY id").all();
  res.json(rows);
});

// 管理员：删除成员（不能删自己、不能删最后一个管理员）
app.delete('/api/users/:id', requireAdmin, (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!target) return res.status(404).json({ error: '账号不存在' });
  if (target.id === req.session.user.id) return res.status(400).json({ error: '不能删除自己' });
  if (target.role === 'admin') {
    const adminCount = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c;
    if (adminCount <= 1) return res.status(400).json({ error: '至少要保留一个管理员' });
  }
  db.prepare('DELETE FROM users WHERE id=?').run(target.id);
  res.json({ ok: true });
});

// 管理员：修改角色（设为/取消管理员）
app.put('/api/users/:id/role', requireAdmin, (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!target) return res.status(404).json({ error: '账号不存在' });
  const { role } = req.body;
  if (!['admin', 'member'].includes(role)) return res.status(400).json({ error: '角色只能是 admin 或 member' });
  if (target.role === 'admin' && role === 'member') {
    const adminCount = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c;
    if (adminCount <= 1) return res.status(400).json({ error: '至少要保留一个管理员' });
  }
  db.prepare('UPDATE users SET role=? WHERE id=?').run(role, target.id);
  res.json({ ok: true });
});

// 管理员：重置成员密码
app.put('/api/users/:id/password', requireAdmin, (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!target) return res.status(404).json({ error: '账号不存在' });
  const { password } = req.body;
  if (!password || String(password).length < 4) return res.status(400).json({ error: '密码至少 4 位' });
  const hash = bcrypt.hashSync(password, 10);
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hash, target.id);
  res.json({ ok: true });
});

// 管理员：修改显示名
app.put('/api/users/:id/profile', requireAdmin, (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!target) return res.status(404).json({ error: '账号不存在' });
  const { display_name } = req.body;
  db.prepare('UPDATE users SET display_name=? WHERE id=?').run(display_name || target.username, target.id);
  res.json({ ok: true });
});

// ---------- 记录接口 ----------
app.get('/api/records', requireLogin, (req, res) => {
  const { type, q } = req.query;
  let sql = 'SELECT * FROM records WHERE 1=1';
  const params = [];
  if (type && ['拦截', '其他'].includes(type)) { sql += ' AND issue_type=?'; params.push(type); }
  if (q) { sql += ' AND (order_no LIKE ? OR remark LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
  sql += ' ORDER BY created_at DESC';
  const rows = db.prepare(sql).all(...params).map(r => ({ ...r, images: JSON.parse(r.images || '[]') }));
  res.json(rows);
});

app.post('/api/records', requireLogin, upload.array('images', 6), (req, res) => {
  const { order_no, issue_type, amount, remark } = req.body;
  if (!order_no || !order_no.trim()) return res.status(400).json({ error: '订单号必填' });
  if (!['拦截', '其他'].includes(issue_type)) return res.status(400).json({ error: '请选择问题类型' });
  let amt = null;
  if (issue_type === '其他') {
    amt = parseFloat(amount);
    if (isNaN(amt)) return res.status(400).json({ error: '选择“其他”时必须填写有效金额' });
  }
  const images = (req.files || []).map(f => f.filename);
  const info = db.prepare(`INSERT INTO records (order_no, issue_type, amount, images, remark, created_by)
    VALUES (?,?,?,?,?,?)`)
    .run(order_no.trim(), issue_type, amt, JSON.stringify(images), remark || '', req.session.user.username);
  res.json({ id: info.lastInsertRowid });
});

app.put('/api/records/:id', requireLogin, upload.array('images', 6), (req, res) => {
  const rec = db.prepare('SELECT * FROM records WHERE id=?').get(req.params.id);
  if (!rec) return res.status(404).json({ error: '记录不存在' });

  const { order_no, issue_type, amount, remark, keep_images } = req.body;
  if (!order_no || !order_no.trim()) return res.status(400).json({ error: '订单号必填' });
  if (!['拦截', '其他'].includes(issue_type)) return res.status(400).json({ error: '请选择问题类型' });
  let amt = null;
  if (issue_type === '其他') {
    amt = parseFloat(amount);
    if (isNaN(amt)) return res.status(400).json({ error: '选择“其他”时必须填写有效金额' });
  }
  // 保留旧图 + 新上传图
  let oldImages = JSON.parse(rec.images || '[]');
  if (keep_images) {
    try { oldImages = JSON.parse(keep_images); } catch (e) {}
  }
  const newImages = (req.files || []).map(f => f.filename);
  const all = [...oldImages, ...newImages];
  db.prepare(`UPDATE records SET order_no=?, issue_type=?, amount=?, images=?, remark=?, updated_at=datetime('now','localtime') WHERE id=?`)
    .run(order_no.trim(), issue_type, amt, JSON.stringify(all), remark || '', rec.id);
  res.json({ ok: true });
});

app.delete('/api/records/:id', requireAdmin, (req, res) => {
  const rec = db.prepare('SELECT images FROM records WHERE id=?').get(req.params.id);
  if (!rec) return res.status(404).json({ error: '记录不存在' });
  JSON.parse(rec.images || '[]').forEach(fn => {
    try { fs.unlinkSync(path.join(UPLOAD_DIR, fn)); } catch (e) {}
  });
  db.prepare('DELETE FROM records WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// 统计
app.get('/api/stats', requireLogin, (req, res) => {
  const total = db.prepare('SELECT COUNT(*) c FROM records').get().c;
  const intercept = db.prepare("SELECT COUNT(*) c FROM records WHERE issue_type='拦截'").get().c;
  const other = db.prepare("SELECT COUNT(*) c FROM records WHERE issue_type='其他'").get().c;
  const amountSum = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM records WHERE issue_type='其他'").get().s;
  const byOrder = db.prepare("SELECT order_no, SUM(amount) s FROM records WHERE issue_type='其他' GROUP BY order_no ORDER BY s DESC").all();
  res.json({ total, intercept, other, amountSum, byOrder });
});

// 导出 CSV（管理员）
app.get('/api/export', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM records ORDER BY created_at ASC').all();
  // 图片链接前缀：优先用 PUBLIC_URL 环境变量，否则取当前请求的协议+主机
  const base = (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  const header = ['订单号', '问题', '金额', '图片', '备注', '录入人', '录入时间'];
  const esc = v => { v = (v == null ? '' : String(v)); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const lines = [header.join(',')];
  rows.forEach(r => {
    let imgs = [];
    try { imgs = JSON.parse(r.images || '[]'); } catch (e) {}
    const imgLinks = imgs.map(fn => `${base}/uploads/${fn}`).join(' ');
    lines.push([r.order_no, r.issue_type, r.amount ?? '', imgLinks, r.remark, r.created_by, r.created_at].map(esc).join(','));
  });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename=records.csv');
  res.send('\ufeff' + lines.join('\n'));
});

app.listen(PORT, () => console.log(`服务已启动：http://localhost:${PORT}`));
