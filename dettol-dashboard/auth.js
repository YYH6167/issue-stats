/**
 * 登录 / 会话工具（仅用 Node 内置 crypto）
 */
const crypto = require('crypto');

const COOKIE_NAME = 'dd_session';
const SESSION_DAYS = 7;

function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const pass = crypto.scryptSync(String(password), s, 64).toString('hex');
  return { salt: s, pass };
}

function verifyPassword(password, salt, pass) {
  try {
    const h = crypto.scryptSync(String(password), String(salt), 64);
    const b = Buffer.from(String(pass), 'hex');
    if (b.length !== h.length) return false;
    return crypto.timingSafeEqual(h, b);
  } catch (e) {
    return false;
  }
}

function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

function sessionCookie(token, secure, maxAgeSec) {
  const parts = [
    COOKIE_NAME + '=' + token,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + (maxAgeSec === undefined ? SESSION_DAYS * 86400 : maxAgeSec)
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function clearCookie(secure) {
  return sessionCookie('', secure, 0);
}

function isSecure(req) {
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function tokenFrom(req) {
  return parseCookies(req)[COOKIE_NAME] || '';
}

function sessionExpiry() {
  return new Date(Date.now() + SESSION_DAYS * 86400 * 1000);
}

/* 简单的登录失败限流：同一 IP 5 分钟内最多 8 次失败 */
const fails = new Map();
function tooManyFails(ip) {
  const rec = fails.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.first > 5 * 60 * 1000) {
    fails.delete(ip);
    return false;
  }
  return rec.count >= 8;
}
function noteFail(ip) {
  const rec = fails.get(ip);
  if (!rec || Date.now() - rec.first > 5 * 60 * 1000) fails.set(ip, { first: Date.now(), count: 1 });
  else rec.count++;
}
function clearFails(ip) {
  fails.delete(ip);
}

module.exports = {
  COOKIE_NAME, hashPassword, verifyPassword, newToken, parseCookies,
  sessionCookie, clearCookie, isSecure, tokenFrom, sessionExpiry,
  tooManyFails, noteFail, clearFails
};
