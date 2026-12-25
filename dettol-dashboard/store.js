/**
 * 数据存储层：优先 PostgreSQL（Railway 插件自动注入 DATABASE_URL），
 * 未配置数据库时退化为本地 JSON 文件（便于本机调试）。
 *
 * 语义：
 *   getAll()                 -> { days: {shop:{ 'YYYY-MM-DD': rec }}, targets: {shop:{monthTarget,yearTarget}} }
 *   push({days,targets})     -> 按行 upsert；值为 null 表示删除该天
 *   replace(doc)             -> 整库覆盖（导入备份用）
 */
const fs = require('fs');
const path = require('path');

const DATABASE_URL = process.env.DATABASE_URL || '';
const USE_PG = /^postgres(ql)?:\/\//i.test(DATABASE_URL);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE_PATH = path.join(DATA_DIR, 'state.json');

let pool = null;

/* ---------------- PostgreSQL ---------------- */
async function pgInit() {
  const { Pool } = require('pg');
  const internal = /railway\.internal/i.test(DATABASE_URL);
  pool = new Pool({
    connectionString: DATABASE_URL,
    max: 5,
    ssl: internal ? false : { rejectUnauthorized: false }
  });
  pool.on('error', (e) => console.error('[pg] pool error', e.message));
  await pool.query(`
    create table if not exists shop_days (
      shop text not null,
      day date not null,
      rec jsonb not null,
      updated_at timestamptz not null default now(),
      primary key (shop, day)
    );
    create table if not exists shop_settings (
      shop text primary key,
      data jsonb not null default '{}'::jsonb,
      updated_at timestamptz not null default now()
    );
    create table if not exists app_users (
      id bigserial primary key,
      username text unique not null,
      pass text not null,
      salt text not null,
      role text not null default 'member',
      created_at timestamptz not null default now()
    );
    create table if not exists app_sessions (
      token text primary key,
      user_id bigint not null references app_users(id) on delete cascade,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null
    );
  `);
}

async function pgGetAll() {
  const daysRes = await pool.query(
    `select shop, to_char(day,'YYYY-MM-DD') as day, rec, updated_at from shop_days`
  );
  const setRes = await pool.query(`select shop, data from shop_settings`);
  const days = {};
  daysRes.rows.forEach((r) => {
    if (!days[r.shop]) days[r.shop] = {};
    days[r.shop][r.day] = r.rec;
  });
  const targets = {};
  setRes.rows.forEach((r) => {
    targets[r.shop] = {
      monthTarget: (r.data && r.data.monthTarget) || {},
      yearTarget: (r.data && r.data.yearTarget) || {}
    };
  });
  return { days, targets };
}

async function pgPush(payload) {
  const days = payload.days || {};
  const targets = payload.targets || {};
  let touched = 0;
  const client = await pool.connect();
  try {
    await client.query('begin');
    for (const shop of Object.keys(days)) {
      for (const day of Object.keys(days[shop])) {
        const rec = days[shop][day];
        if (rec === null || typeof rec === 'undefined') {
          await client.query(`delete from shop_days where shop=$1 and day=$2`, [shop, day]);
        } else {
          await client.query(
            `insert into shop_days (shop, day, rec, updated_at) values ($1,$2,$3::jsonb, now())
             on conflict (shop, day) do update set rec = excluded.rec, updated_at = now()`,
            [shop, day, JSON.stringify(rec)]
          );
        }
        touched++;
      }
    }
    for (const shop of Object.keys(targets)) {
      const t = targets[shop] || {};
      await client.query(
        `insert into shop_settings (shop, data, updated_at) values ($1,$2::jsonb, now())
         on conflict (shop) do update set data = shop_settings.data || excluded.data, updated_at = now()`,
        [shop, JSON.stringify({ monthTarget: t.monthTarget || {}, yearTarget: t.yearTarget || {} })]
      );
      touched++;
    }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return touched;
}

async function pgReplace(doc) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('delete from shop_days');
    await client.query('delete from shop_settings');
    const shops = (doc && doc.shops) || {};
    for (const shop of Object.keys(shops)) {
      const s = shops[shop] || {};
      const daily = s.daily || {};
      for (const day of Object.keys(daily)) {
        await client.query(
          `insert into shop_days (shop, day, rec, updated_at) values ($1,$2,$3::jsonb, now())`,
          [shop, day, JSON.stringify(daily[day])]
        );
      }
      await client.query(
        `insert into shop_settings (shop, data, updated_at) values ($1,$2::jsonb, now())`,
        [shop, JSON.stringify({ monthTarget: s.monthTarget || {}, yearTarget: s.yearTarget || {} })]
      );
    }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/* ---------------- 本地 JSON 文件（调试用） ---------------- */
function fileRead() {
  try {
    const raw = fs.readFileSync(FILE_PATH, 'utf8');
    const d = JSON.parse(raw);
    return { days: d.days || {}, targets: d.targets || {} };
  } catch (e) {
    return { days: {}, targets: {} };
  }
}
function fileWrite(obj) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, FILE_PATH);
}

/* ---------------- 统一导出 ---------------- */
async function init() {
  if (USE_PG) {
    await pgInit();
    console.log('[store] PostgreSQL 已连接');
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    console.log('[store] 未配置 DATABASE_URL，使用本地文件存储：' + FILE_PATH);
  }
}

async function getAll() {
  if (USE_PG) return pgGetAll();
  return fileRead();
}

async function push(payload) {
  if (USE_PG) return pgPush(payload);
  const db = fileRead();
  let touched = 0;
  const days = payload.days || {};
  for (const shop of Object.keys(days)) {
    db.days[shop] = db.days[shop] || {};
    for (const day of Object.keys(days[shop])) {
      const rec = days[shop][day];
      if (rec === null || typeof rec === 'undefined') delete db.days[shop][day];
      else db.days[shop][day] = rec;
      touched++;
    }
  }
  const targets = payload.targets || {};
  for (const shop of Object.keys(targets)) {
    const t = targets[shop] || {};
    db.targets[shop] = {
      monthTarget: Object.assign({}, db.targets[shop] && db.targets[shop].monthTarget, t.monthTarget || {}),
      yearTarget: Object.assign({}, db.targets[shop] && db.targets[shop].yearTarget, t.yearTarget || {})
    };
    touched++;
  }
  fileWrite(db);
  return touched;
}

async function replace(doc) {
  if (USE_PG) return pgReplace(doc);
  const shops = (doc && doc.shops) || {};
  const db = { days: {}, targets: {} };
  Object.keys(shops).forEach((shop) => {
    const s = shops[shop] || {};
    db.days[shop] = Object.assign({}, s.daily || {});
    db.targets[shop] = { monthTarget: s.monthTarget || {}, yearTarget: s.yearTarget || {} };
  });
  fileWrite(db);
}

function backendName() {
  return USE_PG ? 'postgres' : 'file';
}

/* ---------------- 账号与会话 ---------------- */
const AUTH_PATH = path.join(DATA_DIR, 'auth.json');

function authRead() {
  try {
    const d = JSON.parse(fs.readFileSync(AUTH_PATH, 'utf8'));
    return { users: d.users || [], sessions: d.sessions || [], nextId: d.nextId || 1 };
  } catch (e) {
    return { users: [], sessions: [], nextId: 1 };
  }
}
function authWrite(o) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = AUTH_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2), 'utf8');
  fs.renameSync(tmp, AUTH_PATH);
}

async function userCount() {
  if (USE_PG) {
    const r = await pool.query('select count(*)::int as n from app_users');
    return r.rows[0].n;
  }
  return authRead().users.length;
}

async function createUser(u) {
  if (USE_PG) {
    const r = await pool.query(
      'insert into app_users (username, pass, salt, role) values ($1,$2,$3,$4) returning id, username, role',
      [u.username, u.pass, u.salt, u.role]
    );
    return r.rows[0];
  }
  const db = authRead();
  if (db.users.some(x => x.username.toLowerCase() === u.username.toLowerCase())) {
    const err = new Error('duplicate username');
    err.code = 'DUP';
    throw err;
  }
  const row = { id: db.nextId++, username: u.username, pass: u.pass, salt: u.salt, role: u.role, created_at: new Date().toISOString() };
  db.users.push(row);
  authWrite(db);
  return { id: row.id, username: row.username, role: row.role };
}

async function findUser(username) {
  if (USE_PG) {
    const r = await pool.query('select id, username, pass, salt, role from app_users where lower(username)=lower($1)', [username]);
    return r.rows[0] || null;
  }
  const db = authRead();
  return db.users.find(x => x.username.toLowerCase() === String(username).toLowerCase()) || null;
}

async function listUsers() {
  if (USE_PG) {
    const r = await pool.query('select id, username, role, created_at from app_users order by id');
    return r.rows;
  }
  return authRead().users.map(u => ({ id: u.id, username: u.username, role: u.role, created_at: u.created_at }));
}

async function setPassword(id, pass, salt) {
  if (USE_PG) {
    const r = await pool.query('update app_users set pass=$2, salt=$3 where id=$1', [id, pass, salt]);
    return r.rowCount > 0;
  }
  const db = authRead();
  const u = db.users.find(x => String(x.id) === String(id));
  if (!u) return false;
  u.pass = pass;
  u.salt = salt;
  authWrite(db);
  return true;
}

async function deleteUser(id) {
  if (USE_PG) {
    const r = await pool.query('delete from app_users where id=$1', [id]);
    return r.rowCount > 0;
  }
  const db = authRead();
  const before = db.users.length;
  db.users = db.users.filter(x => String(x.id) !== String(id));
  db.sessions = db.sessions.filter(s => String(s.user_id) !== String(id));
  authWrite(db);
  return db.users.length < before;
}

async function createSession(token, userId, expiresAt) {
  if (USE_PG) {
    await pool.query('insert into app_sessions (token, user_id, expires_at) values ($1,$2,$3)', [token, userId, expiresAt]);
    return;
  }
  const db = authRead();
  db.sessions.push({ token, user_id: userId, created_at: new Date().toISOString(), expires_at: new Date(expiresAt).toISOString() });
  authWrite(db);
}

async function getSession(token) {
  if (!token) return null;
  if (USE_PG) {
    const r = await pool.query(
      `select u.id, u.username, u.role from app_sessions s
       join app_users u on u.id = s.user_id
       where s.token = $1 and s.expires_at > now()`,
      [token]
    );
    return r.rows[0] || null;
  }
  const db = authRead();
  const s = db.sessions.find(x => x.token === token);
  if (!s || new Date(s.expires_at).getTime() < Date.now()) return null;
  const u = db.users.find(x => String(x.id) === String(s.user_id));
  return u ? { id: u.id, username: u.username, role: u.role } : null;
}

async function deleteSession(token) {
  if (!token) return;
  if (USE_PG) {
    await pool.query('delete from app_sessions where token=$1', [token]);
    return;
  }
  const db = authRead();
  db.sessions = db.sessions.filter(x => x.token !== token);
  authWrite(db);
}

async function deleteUserSessions(userId) {
  if (USE_PG) {
    await pool.query('delete from app_sessions where user_id=$1', [userId]);
    return;
  }
  const db = authRead();
  db.sessions = db.sessions.filter(x => String(x.user_id) !== String(userId));
  authWrite(db);
}

module.exports = {
  init, getAll, push, replace, backendName,
  userCount, createUser, findUser, listUsers, setPassword, deleteUser,
  createSession, getSession, deleteSession, deleteUserSessions
};

