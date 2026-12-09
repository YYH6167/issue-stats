'use strict';
/* 重置主账号密码（不会删除任何记录） 用法：node reset-owner.js 新密码 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DB_FILE = path.join(__dirname, 'data', 'db.json');
const next = process.argv[2] || '123456';

if (!fs.existsSync(DB_FILE)) {
  console.error('找不到 data/db.json，请先启动一次服务生成数据文件。');
  process.exit(1);
}
const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
const owner = (db.users || []).find(u => u.role === 'owner');
if (!owner) {
  console.error('数据中没有主账号。');
  process.exit(1);
}
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync(next, salt, 64).toString('hex');
owner.password = salt + ':' + hash;
fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
console.log(`主账号 ${owner.username} 的密码已重置为：${next}`);
