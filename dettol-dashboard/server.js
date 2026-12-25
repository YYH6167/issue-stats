/**
 * 滴露店铺数据看板 —— 静态服务器 + 登录 + 数据同步 API
 * 静态：public/（看板单页 + 登录界面）
 * 数据：PostgreSQL（Railway 注入 DATABASE_URL）；本地无库时用 data/*.json
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const store = require('./store');
const auth = require('./auth');

const PORT = process.env.PORT || 3000;
const ROOT = path.join(__dirname, 'public');
const MAX_BODY = 8 * 1024 * 1024; // 8MB

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

function json(res, code, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  }, headers || {}));
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

const SHOP_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

async function currentUser(req) {
  const token = auth.tokenFrom(req);
  if (!token) return null;
  return store.getSession(token);
}

function publicUser(u) {
  return u ? { id: u.id, username: u.username, role: u.role } : null;
}

function cleanPush(body) {
  const out = { days: {}, targets: {} };
  const days = body && body.days;
  if (days && typeof days === 'object') {
    Object.keys(days).forEach((shop) => {
      if (!SHOP_RE.test(shop)) return;
      const byDay = days[shop] || {};
      Object.keys(byDay).forEach((day) => {
        if (!DAY_RE.test(day)) return;
        const rec = byDay[day];
        if (rec === null) {
          (out.days[shop] = out.days[shop] || {})[day] = null;
        } else if (rec && typeof rec === 'object') {
          (out.days[shop] = out.days[shop] || {})[day] = rec;
        }
      });
    });
  }
  const targets = body && body.targets;
  if (targets && typeof targets === 'object') {
    Object.keys(targets).forEach((shop) => {
      if (!SHOP_RE.test(shop)) return;
      const t = targets[shop] || {};
      out.targets[shop] = {
        monthTarget: plainObj(t.monthTarget),
        yearTarget: plainObj(t.yearTarget)
      };
    });
  }
  return out;
}

function plainObj(o) {
  const r = {};
  if (o && typeof o === 'object') {
    Object.keys(o).forEach((k) => {
      const v = o[k];
      if (typeof v === 'number' && isFinite(v)) r[k] = v;
    });
  }
  return r;
}

function sendFile(req, res, filePath) {
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const headers = {
      'Content-Type': type,
      'Cache-Control': type.startsWith('text/html') ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    };
    const accept = String(req.headers['accept-encoding'] || '');
    const compressible = /^(text\/|application\/(json|javascript))/.test(type) && buf.length > 1024;
    if (compressible && /\bgzip\b/.test(accept)) {
      zlib.gzip(buf, (e, gz) => {
        if (e) {
          res.writeHead(200, headers);
          res.end(buf);
          return;
        }
        headers['Content-Encoding'] = 'gzip';
        headers['Vary'] = 'Accept-Encoding';
        res.writeHead(200, headers);
        res.end(gz);
      });
    } else {
      res.writeHead(200, headers);
      res.end(buf);
    }
  });
}

function normName(v) {
  return String(v || '').trim();
}

const server = http.createServer(async (req, res) => {
  const rawPath = decodeURIComponent((req.url || '/').split('?')[0].split('#')[0]);
  const secure = auth.isSecure(req);

  try {
    if (rawPath === '/healthz') {
      return json(res, 200, { ok: true, db: store.backendName(), uptime: Math.round(process.uptime()) });
    }

    /* ---------- 登录态 ---------- */
    if (rawPath === '/api/me' && req.method === 'GET') {
      const count = await store.userCount();
      const user = await currentUser(req);
      if (user) return json(res, 200, { ok: true, user: publicUser(user), needSetup: false });
      return json(res, 401, { ok: false, needSetup: count === 0 });
    }

    if (rawPath === '/api/setup' && req.method === 'POST') {
      const count = await store.userCount();
      if (count > 0) return json(res, 403, { ok: false, error: '已存在管理员，请直接登录' });
      const body = await readBody(req);
      const username = normName(body.username);
      const password = String(body.password || '');
      if (username.length < 2 || username.length > 32) return json(res, 400, { ok: false, error: '用户名需 2–32 个字符' });
      if (password.length < 6) return json(res, 400, { ok: false, error: '密码至少 6 位' });
      const { salt, pass } = auth.hashPassword(password);
      const u = await store.createUser({ username, pass, salt, role: 'admin' });
      const token = auth.newToken();
      await store.createSession(token, u.id, auth.sessionExpiry());
      return json(res, 200, { ok: true, user: publicUser(u) }, { 'Set-Cookie': auth.sessionCookie(token, secure) });
    }

    if (rawPath === '/api/login' && req.method === 'POST') {
      const ip = clientIp(req);
      if (auth.tooManyFails(ip)) return json(res, 429, { ok: false, error: '尝试次数过多，请 5 分钟后再试' });
      const body = await readBody(req);
      const username = normName(body.username);
      const password = String(body.password || '');
      const u = await store.findUser(username);
      if (!u || !auth.verifyPassword(password, u.salt, u.pass)) {
        auth.noteFail(ip);
        return json(res, 401, { ok: false, error: '用户名或密码不正确' });
      }
      auth.clearFails(ip);
      const token = auth.newToken();
      await store.createSession(token, u.id, auth.sessionExpiry());
      return json(res, 200, { ok: true, user: publicUser(u) }, { 'Set-Cookie': auth.sessionCookie(token, secure) });
    }

    if (rawPath === '/api/logout' && req.method === 'POST') {
      const token = auth.tokenFrom(req);
      await store.deleteSession(token);
      return json(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie(secure) });
    }

    /* ---------- 成员管理（仅管理员） ---------- */
    if (rawPath === '/api/users') {
      const me = await currentUser(req);
      if (!me) return json(res, 401, { ok: false, error: '请先登录' });
      if (me.role !== 'admin') return json(res, 403, { ok: false, error: '仅管理员可管理成员' });

      if (req.method === 'GET') {
        const users = await store.listUsers();
        return json(res, 200, { ok: true, users: users.map(u => ({ id: u.id, username: u.username, role: u.role, created_at: u.created_at })) });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const username = normName(body.username);
        const password = String(body.password || '');
        const role = body.role === 'admin' ? 'admin' : 'member';
        if (username.length < 2 || username.length > 32) return json(res, 400, { ok: false, error: '用户名需 2–32 个字符' });
        if (password.length < 6) return json(res, 400, { ok: false, error: '密码至少 6 位' });
        const { salt, pass } = auth.hashPassword(password);
        try {
          const u = await store.createUser({ username, pass, salt, role });
          return json(res, 200, { ok: true, user: publicUser(u) });
        } catch (e) {
          if (e.code === '23505' || e.code === 'DUP') return json(res, 409, { ok: false, error: '该用户名已存在' });
          throw e;
        }
      }
      return json(res, 405, { ok: false, error: 'method not allowed' });
    }

    const userPwdMatch = rawPath.match(/^\/api\/users\/([0-9a-zA-Z_-]+)\/password$/);
    if (userPwdMatch && req.method === 'POST') {
      const me = await currentUser(req);
      if (!me) return json(res, 401, { ok: false, error: '请先登录' });
      if (me.role !== 'admin') return json(res, 403, { ok: false, error: '仅管理员可管理成员' });
      const body = await readBody(req);
      const password = String(body.password || '');
      if (password.length < 6) return json(res, 400, { ok: false, error: '密码至少 6 位' });
      const { salt, pass } = auth.hashPassword(password);
      const okSet = await store.setPassword(userPwdMatch[1], pass, salt);
      if (okSet) await store.deleteUserSessions(userPwdMatch[1]);
      return json(res, okSet ? 200 : 404, okSet ? { ok: true } : { ok: false, error: '成员不存在' });
    }

    const userDelMatch = rawPath.match(/^\/api\/users\/([0-9a-zA-Z_-]+)$/);
    if (userDelMatch && req.method === 'DELETE') {
      const me = await currentUser(req);
      if (!me) return json(res, 401, { ok: false, error: '请先登录' });
      if (me.role !== 'admin') return json(res, 403, { ok: false, error: '仅管理员可管理成员' });
      const id = userDelMatch[1];
      if (String(me.id) === String(id)) return json(res, 400, { ok: false, error: '不能删除当前登录的账号' });
      const users = await store.listUsers();
      const target = users.find(u => String(u.id) === String(id));
      if (!target) return json(res, 404, { ok: false, error: '成员不存在' });
      const admins = users.filter(u => u.role === 'admin');
      if (target.role === 'admin' && admins.length <= 1) return json(res, 400, { ok: false, error: '至少保留一个管理员' });
      await store.deleteUserSessions(id);
      const okDel = await store.deleteUser(id);
      return json(res, okDel ? 200 : 404, okDel ? { ok: true } : { ok: false, error: '成员不存在' });
    }

    /* ---------- 业务数据（需登录） ---------- */
    if (rawPath === '/api/data' && req.method === 'GET') {
      const me = await currentUser(req);
      if (!me) return json(res, 401, { ok: false, error: '请先登录' });
      const data = await store.getAll();
      return json(res, 200, { ok: true, days: data.days, targets: data.targets, serverTime: Date.now() });
    }

    if (rawPath === '/api/push' && req.method === 'POST') {
      const me = await currentUser(req);
      if (!me) return json(res, 401, { ok: false, error: '请先登录' });
      const body = await readBody(req);
      const payload = cleanPush(body);
      payload.updatedBy = me.username;
      const n = await store.push(payload);
      return json(res, 200, { ok: true, touched: n, serverTime: Date.now() });
    }

    if (rawPath === '/api/replace' && req.method === 'POST') {
      const me = await currentUser(req);
      if (!me) return json(res, 401, { ok: false, error: '请先登录' });
      if (me.role !== 'admin') return json(res, 403, { ok: false, error: '仅管理员可导入覆盖数据库' });
      const body = await readBody(req);
      if (!body || !body.doc || !body.doc.shops) return json(res, 400, { ok: false, error: 'doc required' });
      await store.replace(body.doc);
      return json(res, 200, { ok: true, serverTime: Date.now() });
    }

    if (rawPath.startsWith('/api/')) return json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    console.error('[api]', e && e.message);
    return json(res, 500, { ok: false, error: (e && e.message) || 'server error' });
  }

  // 静态资源
  const safePath = path.normalize(rawPath).replace(/^(\.\.[/\\])+/, '');
  const target = path.join(ROOT, safePath === '/' ? 'index.html' : safePath);
  if (!target.startsWith(ROOT)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden');
    return;
  }
  fs.stat(target, (err, st) => {
    if (!err && st.isFile()) return sendFile(req, res, target);
    if (!err && st.isDirectory()) return sendFile(req, res, path.join(target, 'index.html'));
    return sendFile(req, res, path.join(ROOT, 'index.html'));
  });
});

(async () => {
  try {
    await store.init();
  } catch (e) {
    console.error('[store] 初始化失败：', e && e.message);
    console.error('提示：若 Railway 已挂 PostgreSQL，请确认 DATABASE_URL 变量已注入并重新部署。');
  }
  server.listen(PORT, '0.0.0.0', () => {
    console.log('[dettol-dashboard] listening on http://0.0.0.0:' + PORT + '  (store=' + store.backendName() + ')');
  });
})();
