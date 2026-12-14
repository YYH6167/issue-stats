/**
 * 快递问题统计系统 · 服务端
 * 零依赖，只需 Node.js 18+，数据保存在 data/ 目录（JSON + 图片文件）
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const UPLOADS = path.join(DATA, 'uploads');
const DB_FILE = path.join(DATA, 'db.json');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

fs.mkdirSync(UPLOADS, { recursive: true });

/* ========================= 安全加固 ========================= */
/* 访问口令：设置环境变量 ACCESS_PASSWORD 后，打开站点需先输入口令 */
const ACCESS_PWD = (process.env.ACCESS_PASSWORD || '').trim();
const ACCESS_TOKEN = ACCESS_PWD
  ? crypto.createHash('sha256').update('kdacc:' + ACCESS_PWD).digest('hex')
  : '';

/* 登录失败限流：同一 IP 10 分钟内最多错 5 次，超过锁 10 分钟 */
const LOGIN_MAX_FAIL = 5;
const LOGIN_LOCK_MS = 10 * 60 * 1000;
const loginFails = new Map();

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || 'unknown';
}
function loginLockLeft(ip) {
  const v = loginFails.get(ip);
  if (!v || !v.until) return 0;
  if (Date.now() < v.until) return Math.ceil((v.until - Date.now()) / 1000);
  loginFails.delete(ip);
  return 0;
}
function noteLoginFail(ip) {
  const v = loginFails.get(ip) || { n: 0, until: 0 };
  v.n += 1;
  if (v.n >= LOGIN_MAX_FAIL) { v.until = Date.now() + LOGIN_LOCK_MS; v.n = 0; }
  loginFails.set(ip, v);
}
function clearLoginFail(ip) {
  loginFails.delete(ip);
}

/* ========================= 数据层 ========================= */
let DB = { users: [], records: [], sessions: {} };
if (fs.existsSync(DB_FILE)) {
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    DB.users = raw.users || [];
    DB.records = raw.records || [];
    DB.sessions = raw.sessions || {};
  } catch (e) {
    console.error('[warn] db.json 解析失败，将使用空库：', e.message);
  }
}
DB.users = DB.users || [];
DB.records = DB.records || [];
DB.sessions = DB.sessions || {};

const newId = (n = 8) => crypto.randomBytes(n).toString('hex');

function hashPwd(pwd, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  return salt + ':' + h;
}
function verifyPwd(pwd, stored) {
  if (!stored || stored.indexOf(':') < 0) return false;
  const [salt, h] = stored.split(':');
  const calc = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(calc, 'hex'));
}

let saveTimer = null;
function saveNow() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(DB, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 150);
}

/* 首次启动创建主账号 */
if (!DB.users.length) {
  DB.users.push({
    id: newId(), username: 'admin', password: hashPwd('123456'),
    name: '主账号', phone: '', role: 'owner', active: true, createdAt: Date.now()
  });
  saveNow();
  console.log('[init] 已创建主账号 admin / 123456');
}

/* ========================= 会话 ========================= */
const DAY = 86400000;

function createSession(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  DB.sessions[token] = { userId, at: Date.now() };
  save();
  return token;
}
function cookieOf(req, name) {
  const raw = req.headers.cookie || '';
  const parts = raw.split(';');
  for (const p of parts) {
    const i = p.indexOf('=');
    if (i < 0) continue;
    if (p.slice(0, i).trim() === name) return decodeURIComponent(p.slice(i + 1).trim());
  }
  return null;
}
function currentUser(req) {
  const t = cookieOf(req, 'sid');
  if (!t) return null;
  const s = DB.sessions[t];
  if (!s) return null;
  if (Date.now() - s.at > 7 * DAY) { delete DB.sessions[t]; save(); return null; }
  const u = DB.users.find(x => x.id === s.userId);
  if (!u || !u.active) return null;
  return u;
}
function publicUser(u) {
  return { id: u.id, username: u.username, name: u.name || u.username, phone: u.phone || '', role: u.role, active: !!u.active, createdAt: u.createdAt };
}

/* ========================= 通用工具 ========================= */
const isAdmin = u => u && (u.role === 'owner' || u.role === 'admin');

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}
function readJson(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('请求内容过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(new Error('请求格式错误')); }
    });
    req.on('error', reject);
  });
}

/* ========================= 图片 ========================= */
function saveImage(item) {
  const m = /^data:image\/[a-zA-Z+]+;base64,(.*)$/.exec(item.dataUrl || '');
  if (!m) throw new Error('图片数据格式不正确');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 8 * 1024 * 1024) throw new Error('单张图片不能超过 8MB');
  const id = newId(10);
  fs.writeFileSync(path.join(UPLOADS, id + '.jpg'), buf);
  let name = String(item.name || '图片.jpg').replace(/[\\/:*?"<>|]/g, '_');
  if (!/\.(jpg|jpeg|png|webp)$/i.test(name)) name += '.jpg';
  return { id, name, size: buf.length, createdAt: Date.now() };
}
function deleteImage(id) {
  const f = path.join(UPLOADS, String(id).replace(/[^a-f0-9]/g, '') + '.jpg');
  fs.unlink(f, () => {});
}
function toClientRecord(r) {
  return {
    id: r.id, waybill: r.waybill, issue: r.issue, amount: r.amount, remark: r.remark || '',
    images: (r.images || []).map(i => ({ id: i.id, name: i.name, url: '/api/img/' + i.id })),
    createdBy: r.createdBy, createdByName: r.createdByName,
    createdAt: r.createdAt, updatedAt: r.updatedAt || r.createdAt,
    updatedByName: r.updatedByName || ''
  };
}

/* ========================= 记录校验 ========================= */
function validateRecord(b) {
  const waybill = String(b.waybill || '').trim();
  if (!waybill) return '请填写快递单号';
  if (waybill.length > 64) return '快递单号过长';
  if (!['拦截', '其他'].includes(b.issue)) return '请选择问题类型';
  if (b.issue === '其他') {
    if (b.amount === '' || b.amount === null || b.amount === undefined) return '问题类型为“其他”时，金额为必填项';
  }
  if (b.amount !== '' && b.amount !== null && b.amount !== undefined) {
    const n = Number(b.amount);
    if (!isFinite(n) || n < 0) return '金额必须是大于等于 0 的数字';
  }
  return null;
}
function normalizeAmount(v) {
  if (v === '' || v === null || v === undefined) return null;
  return Math.round(Number(v) * 100) / 100;
}

/* ========================= CSV / XLSX / ZIP ========================= */
function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return '"' + s.replace(/"/g, '""') + '"';
}
function buildCsv(rows) {
  return '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 生成兼容性良好的 ZIP（仅存储，不压缩） */
function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data);
    const crc = crc32(data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);           // UTF-8 文件名
    lh.writeUInt16LE(0, 8);                // 存储方式
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0x21, 12);            // 1980-01-01
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, name, data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);

    offset += 30 + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([Buffer.concat(locals), centralBuf, eocd]);
}

function xmlEsc(s) {
  return String(s).replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
}
function colName(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/** 用内联字符串生成最小可用的 xlsx */
function buildXlsx(sheetName, rows, widths) {
  let sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
  if (widths && widths.length) {
    sheet += '<cols>' + widths.map((w, i) =>
      `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('') + '</cols>';
  }
  sheet += '<sheetData>';
  rows.forEach((row, ri) => {
    sheet += `<row r="${ri + 1}">`;
    row.forEach((cell, ci) => {
      const ref = colName(ci + 1) + (ri + 1);
      if (typeof cell === 'number' && isFinite(cell)) {
        sheet += `<c r="${ref}"><v>${cell}</v></c>`;
      } else if (cell === null || cell === undefined || cell === '') {
        sheet += `<c r="${ref}"/>`;
      } else {
        sheet += `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(cell)}</t></is></c>`;
      }
    });
    sheet += '</row>';
  });
  sheet += '</sheetData></worksheet>';

  const ct = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '</Types>';
  const rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';
  const wb = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${xmlEsc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const wbRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '</Relationships>';

  return makeZip([
    { name: '[Content_Types].xml', data: ct },
    { name: '_rels/.rels', data: rels },
    { name: 'xl/workbook.xml', data: wb },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/worksheets/sheet1.xml', data: sheet }
  ]);
}

/* ========================= 导出数据组装 ========================= */
function exportRows(list, req) {
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host || ('localhost:' + PORT);
  const base = `${proto}://${host}`;
  const head = ['序号', '快递单号', '问题类型', '金额(元)', '备注', '图片数量', '图片名称', '录入人', '录入时间'];
  const body = list.map((r, i) => [
    i + 1,
    r.waybill,
    r.issue,
    r.amount === null || r.amount === undefined ? '' : Number(r.amount),
    r.remark || '',
    (r.images || []).length,
    imageNames(r).join('、'),
    r.createdByName,
    fmtTime(r.createdAt)
  ]);
  return { head, body };
}

/* 图片导出名：与 ZIP 包里的文件名完全一致，按单号对应 */
function imageNames(r) {
  const safe = String(r.waybill || '').replace(/[\\/:*?"<>|]/g, '_');
  return (r.images || []).map((im, k) => `${safe}_${r.issue}_${k + 1}.jpg`);
}
function pad(n) { return String(n).padStart(2, '0'); }
/* 统一按北京时间格式化，避免服务器跑在 UTC 时差 8 小时 */
function fmtTime(ts) {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(new Date(ts));
    const o = {};
    for (const p of parts) o[p.type] = p.value;
    return `${o.year}-${o.month}-${o.day} ${o.hour}:${o.minute}`;
  } catch (e) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
}
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/* ========================= 路由 ========================= */
async function handleApi(p, u, req, res) {
  const method = req.method;

  /* 图片（需要登录态，浏览器会自带 Cookie） */
  const imgMatch = /^\/api\/img\/([a-f0-9]+)$/.exec(p);
  if (imgMatch && method === 'GET') {
    if (!currentUser(req)) return json(res, 401, { error: '请先登录' });
    const file = path.join(UPLOADS, imgMatch[1] + '.jpg');
    return fs.readFile(file, (err, buf) => {
      if (err) return json(res, 404, { error: '图片不存在' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=2592000' });
      res.end(buf);
    });
  }

  /* 健康检查（部署平台探活用，无需登录） */
  if (p === '/api/health' && method === 'GET') return json(res, 200, { ok: true, time: Date.now() });

  /* 登录 */
  if (p === '/api/login' && method === 'POST') {
    const body = await readJson(req);
    const username = String(body.username || '').trim();
    const pwd = String(body.password || '');
    /* 限流按「IP + 账号」组合计数，避免同一办公室里一个人输错把全员锁住 */
    const key = clientIp(req) + '|' + username.toLowerCase();
    const left = loginLockLeft(key);
    if (left > 0) {
      return json(res, 429, { error: `该账号密码错误次数过多，请 ${Math.ceil(left / 60)} 分钟后再试` });
    }
    const user = DB.users.find(x => x.username.toLowerCase() === username.toLowerCase());
    if (!user || !verifyPwd(pwd, user.password)) {
      noteLoginFail(key);
      const t = loginFails.get(key);
      const tip = t && t.until ? '，该账号已暂时锁定 10 分钟' : `，还可尝试 ${LOGIN_MAX_FAIL - (t ? t.n : 0)} 次`;
      return json(res, 401, { error: '账号或密码错误' + tip });
    }
    if (!user.active) return json(res, 403, { error: '该账号已停用，请联系管理员' });
    clearLoginFail(key);
    const token = createSession(user.id);
    res.setHeader('Set-Cookie', `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}`);
    return json(res, 200, { user: publicUser(user) });
  }

  const me = currentUser(req);
  if (!me) return json(res, 401, { error: '登录已失效，请重新登录' });

  /* 当前用户 */
  if (p === '/api/me' && method === 'GET') return json(res, 200, { user: publicUser(me) });

  /* 管理员：批量导入历史记录（保留原录入人、时间与图片） */
  if (p === '/api/admin/import' && method === 'POST') {
    if (!isAdmin(me)) return json(res, 403, { error: '需要管理员权限' });
    const body = await readJson(req, 60 * 1024 * 1024);
    const list = Array.isArray(body.records) ? body.records.slice(0, 1000) : [];
    let added = 0, skipped = 0, failed = 0;
    for (const item of list) {
      const waybill = String(item.waybill || '').trim();
      if (!waybill) { failed++; continue; }
      if (DB.records.some(r => r.waybill.toLowerCase() === waybill.toLowerCase())) { skipped++; continue; }
      const issue = item.issue === '拦截' ? '拦截' : '其他';
      let amount = null;
      if (item.amount !== null && item.amount !== undefined && item.amount !== '') {
        const n = Number(item.amount);
        amount = isFinite(n) ? Math.max(0, Math.round(n * 100) / 100) : null;
      }
      if (issue === '其他' && amount === null) amount = 0;
      const images = [];
      for (const d of (item.images || []).slice(0, 9)) {
        try { if (typeof d === 'string' && d) images.push(saveImage({ dataUrl: d })); } catch (e) {}
      }
      const createdAt = Number(item.createdAt) > 0 ? Number(item.createdAt) : Date.now();
      DB.records.push({
        id: newId(), waybill, issue, amount,
        remark: String(item.remark || '').slice(0, 500),
        images,
        createdBy: String(item.createdBy || me.id),
        createdByName: String(item.createdByName || '导入'),
        createdAt,
        updatedAt: createdAt
      });
      added++;
    }
    saveNow();
    return json(res, 200, { added, skipped, failed, total: DB.records.length });
  }

  /* 管理员：把整个数据目录打包下载（运维备份用，含 app.db / db.json / uploads） */
  if (p === '/api/admin/backup.zip' && method === 'GET') {
    if (!isAdmin(me)) return json(res, 403, { error: '需要管理员权限' });
    const files = [];
    const MAX = 300 * 1024 * 1024;
    let total = 0;
    (function walk(dir, prefix) {
      let list = [];
      try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const d of list) {
        const full = path.join(dir, d.name);
        const rel = prefix ? prefix + '/' + d.name : d.name;
        if (d.isDirectory()) { walk(full, rel); continue; }
        try {
          const st = fs.statSync(full);
          total += st.size;
          if (total > MAX) return;
          files.push({ name: rel, data: fs.readFileSync(full) });
        } catch (e) {}
      }
    })(DATA, '');
    const buf = makeZip(files);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="kd-backup-${stamp()}.zip"; filename*=UTF-8''${encodeURIComponent('数据备份_' + stamp() + '.zip')}`,
      'Content-Length': buf.length
    });
    return res.end(buf);
  }

  /* 管理员：查看数据目录（运维排查用） */
  if (p === '/api/admin/files' && method === 'GET') {
    if (!isAdmin(me)) return json(res, 403, { error: '需要管理员权限' });
    let items = [];
    try {
      items = fs.readdirSync(DATA).map(n => {
        const f = path.join(DATA, n);
        let size = null, isDir = false;
        try { const st = fs.statSync(f); size = st.size; isDir = st.isDirectory(); } catch (e) {}
        return { name: n, size, isDir };
      });
    } catch (e) {}
    return json(res, 200, { dir: DATA, items });
  }

  /* 管理员：下载数据目录里的单个文件（运维排查用） */
  if (p === '/api/admin/file' && method === 'GET') {
    if (!isAdmin(me)) return json(res, 403, { error: '需要管理员权限' });
    const name = String(u.searchParams.get('name') || '').replace(/[^\w.\-]/g, '');
    if (!name) return json(res, 400, { error: '缺少文件名' });
    const file = path.join(DATA, name);
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return json(res, 404, { error: '文件不存在' });
    const buf = fs.readFileSync(file);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Content-Length': buf.length
    });
    return res.end(buf);
  }

  if (p === '/api/logout' && method === 'POST') {
    const t = cookieOf(req, 'sid');
    if (t) { delete DB.sessions[t]; save(); }
    res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return json(res, 200, { ok: true });
  }

  /* 修改本人密码 */
  if (p === '/api/me/password' && method === 'PUT') {
    const body = await readJson(req);
    if (!verifyPwd(String(body.old || ''), me.password)) return json(res, 400, { error: '原密码不正确' });
    if (String(body.next || '').length < 6) return json(res, 400, { error: '新密码至少 6 位' });
    me.password = hashPwd(String(body.next));
    save();
    return json(res, 200, { ok: true });
  }

  /* 记录列表 */
  if (p === '/api/records' && method === 'GET') {
    const items = DB.records.slice()
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(toClientRecord);
    return json(res, 200, { items });
  }

  /* 新建记录 */
  if (p === '/api/records' && method === 'POST') {
    const body = await readJson(req);
    const err = validateRecord(body);
    if (err) return json(res, 400, { error: err });
    const waybill = String(body.waybill).trim();
    if (DB.records.some(r => r.waybill.toLowerCase() === waybill.toLowerCase())) {
      return json(res, 409, { error: '该快递单号已存在，不能重复录入' });
    }
    const images = [];
    try {
      for (const item of (body.images || []).slice(0, 9)) {
        if (item && item.dataUrl) images.push(saveImage(item));
      }
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
    const rec = {
      id: newId(), waybill, issue: body.issue,
      amount: normalizeAmount(body.amount),
      remark: String(body.remark || '').slice(0, 500),
      images,
      createdBy: me.id, createdByName: me.name || me.username,
      createdAt: Date.now(), updatedAt: Date.now()
    };
    DB.records.push(rec);
    save();
    return json(res, 200, { record: toClientRecord(rec) });
  }

  /* 编辑 / 删除记录 */
  const recMatch = /^\/api\/records\/([a-f0-9]+)$/.exec(p);
  if (recMatch) {
    const rec = DB.records.find(r => r.id === recMatch[1]);
    if (!rec) return json(res, 404, { error: '记录不存在' });
    /* 权限：所有已登录账号都可以修改任意记录；删除仍只有管理员 */
    if (method === 'DELETE' && !isAdmin(me)) {
      return json(res, 403, { error: '只有管理员可以删除记录' });
    }

    if (method === 'PUT') {
      const body = await readJson(req);
      const err = validateRecord(body);
      if (err) return json(res, 400, { error: err });
      const waybill = String(body.waybill).trim();
      if (DB.records.some(r => r.id !== rec.id && r.waybill.toLowerCase() === waybill.toLowerCase())) {
        return json(res, 409, { error: '该快递单号已被其他记录占用' });
      }
      const keepIds = new Set();
      const images = [];
      try {
        for (const item of (body.images || []).slice(0, 9)) {
          if (!item) continue;
          if (item.id) {
            const old = (rec.images || []).find(i => i.id === item.id);
            if (old) { images.push(old); keepIds.add(old.id); }
          } else if (item.dataUrl) {
            const saved = saveImage(item);
            images.push(saved);
            keepIds.add(saved.id);
          }
        }
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      for (const old of (rec.images || [])) if (!keepIds.has(old.id)) deleteImage(old.id);
      rec.waybill = waybill;
      rec.issue = body.issue;
      rec.amount = normalizeAmount(body.amount);
      rec.remark = String(body.remark || '').slice(0, 500);
      rec.images = images;
      rec.updatedAt = Date.now();
      rec.updatedByName = me.name || me.username;
      save();
      return json(res, 200, { record: toClientRecord(rec) });
    }

    if (method === 'DELETE') {
      for (const im of (rec.images || [])) deleteImage(im.id);
      DB.records = DB.records.filter(r => r.id !== rec.id);
      save();
      return json(res, 200, { ok: true });
    }
  }

  /* 账号列表 */
  if (p === '/api/users' && method === 'GET') {
    if (!isAdmin(me)) return json(res, 403, { error: '没有账户管理权限' });
    let list = DB.users.slice();
    if (me.role === 'admin') list = list.filter(x => x.role === 'user');
    return json(res, 200, { users: list.map(publicUser), counts: userCounts() });
  }

  /* 新建账号 */
  if (p === '/api/users' && method === 'POST') {
    if (!isAdmin(me)) return json(res, 403, { error: '没有新建账号权限' });
    const body = await readJson(req);
    const username = String(body.username || '').trim();
    if (!/^[a-zA-Z0-9_]{3,16}$/.test(username)) return json(res, 400, { error: '账号需为 3-16 位字母、数字或下划线' });
    if (DB.users.some(x => x.username.toLowerCase() === username.toLowerCase())) return json(res, 409, { error: '该账号已存在' });
    if (String(body.password || '').length < 6) return json(res, 400, { error: '初始密码至少 6 位' });
    if (body.phone && !/^1[3-9]\d{9}$/.test(String(body.phone))) return json(res, 400, { error: '手机号格式不正确' });
    let role = body.role === 'admin' ? 'admin' : 'user';
    if (me.role !== 'owner' && role === 'admin') return json(res, 403, { error: '管理员只能新建普通账号' });
    const user = {
      id: newId(), username, password: hashPwd(String(body.password)),
      name: String(body.name || username).slice(0, 30), phone: String(body.phone || ''),
      role, active: true, createdAt: Date.now(), createdBy: me.username
    };
    DB.users.push(user);
    save();
    return json(res, 200, { user: publicUser(user) });
  }

  /* 编辑 / 删除账号 */
  const userMatch = /^\/api\/users\/([a-f0-9]+)$/.exec(p);
  if (userMatch) {
    const target = DB.users.find(x => x.id === userMatch[1]);
    if (!target) return json(res, 404, { error: '账号不存在' });
    if (target.role === 'owner' && target.id !== me.id) return json(res, 403, { error: '主账号不可被管理' });
    const allowed = me.role === 'owner' ? (target.id !== me.id)
      : (me.role === 'admin' && target.role === 'user' && target.id !== me.id);
    if (method === 'PUT' || method === 'DELETE') {
      if (!allowed && !(method === 'PUT' && target.id === me.id)) return json(res, 403, { error: '没有权限操作该账号' });
    }

    if (method === 'PUT') {
      const body = await readJson(req);
      if (body.phone !== undefined && body.phone && !/^1[3-9]\d{9}$/.test(String(body.phone))) {
        return json(res, 400, { error: '手机号格式不正确' });
      }
      if (body.password !== undefined && String(body.password) !== '') {
        if (String(body.password).length < 6) return json(res, 400, { error: '密码至少 6 位' });
        target.password = hashPwd(String(body.password));
      }
      if (body.name !== undefined) target.name = String(body.name).slice(0, 30) || target.username;
      if (body.phone !== undefined) target.phone = String(body.phone || '');
      if (body.active !== undefined && target.id !== me.id) target.active = !!body.active;
      if (body.role !== undefined && body.role !== target.role) {
        if (me.role !== 'owner') return json(res, 403, { error: '只有主账号可以设置管理员' });
        if (target.role === 'owner') return json(res, 403, { error: '主账号角色不可修改' });
        if (!['admin', 'user'].includes(body.role)) return json(res, 400, { error: '角色不合法' });
        target.role = body.role;
      }
      target.updatedAt = Date.now();
      save();
      return json(res, 200, { user: publicUser(target) });
    }

    if (method === 'DELETE') {
      DB.users = DB.users.filter(x => x.id !== target.id);
      save();
      return json(res, 200, { ok: true });
    }
  }

  /* 导出（仅管理员） */
  if (p === '/api/export.xlsx' && method === 'GET') {
    if (!isAdmin(me)) return json(res, 403, { error: '导出仅管理员可用' });
    const list = DB.records.slice().sort((a, b) => b.createdAt - a.createdAt);
    const { head, body } = exportRows(list, req);
    const buf = buildXlsx('快递问题统计', [head, ...body], [6, 19, 10, 12, 30, 9, 46, 12, 18]);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="kd-issues-${stamp()}.xlsx"; filename*=UTF-8''${encodeURIComponent('快递问题统计_' + stamp() + '.xlsx')}`,
      'Content-Length': buf.length
    });
    return res.end(buf);
  }

  if (p === '/api/export.zip' && method === 'GET') {
    if (!isAdmin(me)) return json(res, 403, { error: '导出仅管理员可用' });
    const list = DB.records.slice().sort((a, b) => b.createdAt - a.createdAt);
    const { head, body } = exportRows(list, req);
    const files = [{ name: '数据表.csv', data: Buffer.from(buildCsv([head, ...body]), 'utf8') }];
    for (const r of list) {
      for (let k = 0; k < (r.images || []).length; k++) {
        const im = r.images[k];
        const file = path.join(UPLOADS, im.id + '.jpg');
        if (fs.existsSync(file)) {
          const safe = String(r.waybill).replace(/[\\/:*?"<>|]/g, '_');
          files.push({ name: `图片/${safe}_${r.issue}_${k + 1}.jpg`, data: fs.readFileSync(file) });
        }
      }
    }
    const buf = makeZip(files);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="kd-issues-${stamp()}.zip"; filename*=UTF-8''${encodeURIComponent('快递问题统计_' + stamp() + '.zip')}`,
      'Content-Length': buf.length
    });
    return res.end(buf);
  }

  return json(res, 404, { error: '接口不存在' });
}

function userCounts() {
  return {
    all: DB.users.length,
    owner: DB.users.filter(u => u.role === 'owner').length,
    admin: DB.users.filter(u => u.role === 'admin').length,
    user: DB.users.filter(u => u.role === 'user').length
  };
}

/* ========================= 访问口令页 ========================= */
function readRaw(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('请求内容过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function gateHtml(err) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>访问验证</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:radial-gradient(900px 520px at 8% 0%,#dfe8ff 0%,rgba(223,232,255,0) 65%),#f3f5fa;
font-family:'Noto Sans SC','PingFang SC','Microsoft YaHei',system-ui,sans-serif;color:#141b2d}
.card{width:360px;max-width:92vw;background:#fff;border-radius:16px;padding:32px 28px;box-shadow:0 12px 32px rgba(20,36,70,.07)}
h1{margin:0 0 6px;font-size:20px;font-weight:700}
p{margin:0 0 18px;font-size:13px;color:#6b7690}
input{width:100%;height:42px;border:1px solid #e7ebf4;border-radius:10px;padding:0 12px;font-size:14px;outline:none}
input:focus{border-color:#2a5cf6;box-shadow:0 0 0 3px rgba(42,92,246,.12)}
button{width:100%;height:44px;margin-top:14px;border:0;border-radius:10px;background:#2a5cf6;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
button:hover{background:#1d4ae8}
.err{margin-top:12px;font-size:13px;color:#e5453c}
</style></head><body>
<div class="card">
  <h1>访问验证</h1>
  <p>请输入访问口令后继续</p>
  <form method="POST" action="/gate">
    <input name="password" type="password" placeholder="访问口令" autocomplete="off" autofocus />
    <button type="submit">进 入</button>
  </form>
  ${err ? '<div class="err">口令不正确，请重试</div>' : ''}
</div></body></html>`;
}

async function handleGate(req, res, hasErr) {
  if (req.method === 'POST') {
    let pwd = '';
    const ct = String(req.headers['content-type'] || '');
    try {
      const raw = await readRaw(req);
      if (ct.indexOf('application/json') >= 0) {
        const o = JSON.parse(raw || '{}');
        pwd = String(o.password || '');
      } else {
        const m = /(?:^|&)password=([^&]*)/.exec(raw);
        pwd = m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : '';
      }
    } catch (e) { /* 忽略解析错误 */ }
    if (pwd && pwd === ACCESS_PWD) {
      res.writeHead(302, {
        'Set-Cookie': `acc=${ACCESS_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}`,
        'Location': '/'
      });
      return res.end();
    }
    res.writeHead(302, { 'Location': '/gate?e=1' });
    return res.end();
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(gateHtml(hasErr));
}

function serveStatic(p, res) {
  if (p === '/' || p === '/index.html') {
    const file = path.join(PUBLIC, 'index.html');
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('缺少 public/index.html'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
    return;
  }
  if (p === '/api/img/' || p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  const imgMatch = /^\/api\/img\/([a-f0-9]+)$/.exec(p);
  if (imgMatch) {
    const file = path.join(UPLOADS, imgMatch[1] + '.jpg');
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000' });
      res.end(buf);
    });
    return;
  }
  /* 其他静态文件（public 目录） */
  const safe = path.normalize(p).replace(/^(\.\.|\/)+/, '');
  const file = path.join(PUBLIC, safe);
  if (file.startsWith(PUBLIC)) {
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8' };
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 Not Found'); }
      res.writeHead(200, { 'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found');
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = decodeURIComponent(u.pathname);
  try {
    /* 访问口令开关（未设置 ACCESS_PASSWORD 时完全跳过） */
    if (ACCESS_TOKEN) {
      if (p === '/gate') return await handleGate(req, res, u.searchParams.get('e') === '1');
      if (p !== '/api/health' && cookieOf(req, 'acc') !== ACCESS_TOKEN) {
        res.writeHead(302, { 'Location': '/gate' });
        return res.end();
      }
    }
    if (p.startsWith('/api/')) return await handleApi(p, u, req, res);
    return serveStatic(p, res);
  } catch (e) {
    console.error('[error]', req.method, p, e.message);
    if (!res.headersSent) json(res, 500, { error: e.message || '服务器内部错误' });
  }
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  快递问题统计系统 已启动');
  console.log('  本机访问： http://localhost:' + PORT);
  const nets = require('os').networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log('  局域网访问： http://' + net.address + ':' + PORT + '  (' + name + ')');
      }
    }
  }
  console.log('  数据目录： ' + DATA);
  console.log('');
});

process.on('SIGINT', () => { try { saveNow(); } catch (e) {} ; process.exit(0); });
process.on('SIGTERM', () => { try { saveNow(); } catch (e) {} ; process.exit(0); });
//（注：内容由AI生成）
