# 快递问题统计系统（服务端版）

带真实后端的多人在线版本：账号登录、权限分级、数据集中存储、图片附件、Excel 导出。
只需要一台能装 Node.js 的电脑（或云服务器），**不用数据库、不用装任何第三方依赖**。

---

## 一、快速启动（3 步）

1. 安装 Node.js 18 或更高版本：<https://nodejs.org> （一路默认安装即可）
2. 解压本压缩包到任意目录（路径建议不要含空格，例如 `D:\kd-server`）
3. 启动服务：
   - **Windows**：双击 `启动服务-Windows.bat`，保持黑窗口开着
   - **Mac / Linux**：终端执行 `sh 启动服务-Mac-Linux.sh`
     或 `npm start`，也可以直接 `node server.js`
4. 浏览器打开 <http://localhost:3000>

**首次登录**：账号 `admin`，密码 `123456`（登录后右上角「修改密码」里立刻改掉）。

> 启动日志里会打印「局域网访问 http://192.168.x.x:3000」，把这个地址发给同事，同一网络内就能一起用。

---

## 二、多人共用怎么用

### 同一办公室（局域网）
1. 一台电脑当服务器，按上面步骤启动，**这台电脑不要关机/休眠**。
2. 其他同事在同一 WiFi/网线下打开 `http://<服务器电脑IP>:3000`。
3. Windows 首次启动若弹出防火墙提示，选「允许访问」；或在「Windows 防火墙 → 允许应用通过防火墙」里勾选 Node.js 的专用/公用网络。
4. 建议给服务器电脑设置固定 IP（路由器里绑定 MAC），避免地址变化。

### 公网访问（异地/手机也能用）
把整个目录上传到云服务器（阿里云/腾讯云 1 核 2G 即可），安装 Node.js 后：

```bash
cd kd-server
PORT=3000 nohup node server.js > server.log 2>&1 &
```

再用 Nginx 反向代理并配 HTTPS（推荐，否则密码是明文传输）：

```nginx
server {
    listen 80;
    server_name your-domain.com;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        client_max_body_size 40m;
    }
}
```

需要长期运行时用 `pm2` 守护：`npm i -g pm2 && pm2 start server.js --name kd-issues`。

> 想用 GitHub 托管代码并自动部署：代码仓库 + Railway 或 Fly.io 的完整步骤见 **DEPLOY-RAILWAY-FLY.md**；Render 与自建服务器见 **GITHUB-DEPLOY.md**。

---

## 三、功能与规则

**录入**
- 快递单号：必填、全库唯一（前端即时提示 + 服务端强制校验，重复返回 409）
- 问题类型：拦截 / 其他 单选
- 金额：选「其他」时必填，选「拦截」时选填（未填按 0 计入合计）
- 图片：可上传多张（最多 9 张，自动压缩为 JPEG 后存服务器）
- 备注：选填

**统计看板**
- 总单量、拦截单量、其他单量、拦截占比、金额合计、今日新增
- 近 7 日录入趋势（拦截/其他堆叠）

**导出**（仅主账号与管理员可见、可用，服务端二次校验权限）
- 导出 Excel：真正的 `.xlsx`，含序号、单号、问题、金额、备注、图片数量、图片链接、录入人、时间
- 导出含图片：ZIP 包 = `数据表.csv` + `图片/` 目录（按单号命名）

**账户与权限**

| 角色 | 能做什么 |
|---|---|
| 主账号（仅 1 个） | 新建任意角色账号、把普通账号设为管理员/取消、改信息、重置密码、停用、删除；不可被删除或降级 |
| 管理员 | 新建普通账号；编辑/重置密码/停用/删除**普通账号**；可导出；不可操作管理员与主账号 |
| 普通账号 | 录入记录、查看记录；看不到「账户管理」和导出按钮 |

服务端对每个接口都按角色校验，改前端绕不过去。

---

## 四、数据与备份

所有数据都在 `data/` 目录：

- `data/db.json`：账号、记录（含密码的 scrypt 哈希，非明文）
- `data/uploads/`：图片原文件

**备份**：停服务后整个 `data/` 目录复制一份即可；恢复时放回原位。
**迁移**：把整个文件夹（含 `data/`）拷到新机器，装好 Node.js 再启动。

---

## 五、常见问题

**端口 3000 被占用**
换端口启动：Windows `set PORT=8080 && node server.js`；Mac/Linux `PORT=8080 node server.js`。

**忘记主账号密码**
停掉服务，在本目录执行 `node reset-owner.js 新密码`（只重置主账号密码，不动任何数据）。

**同事打不开局域网地址**
① 确认在同一网络；② 服务器电脑防火墙放行 3000；③ 用服务器电脑的局域网 IP，不是 127.0.0.1；④ 公司网络若开了「AP 隔离」，需要走公网部署。

**数据安全提示**
- 局域网内是 HTTP，密码明文传输，只在可信内网使用；对公网请务必配 HTTPS。
- 登录状态 7 天有效，浏览器 Cookie 为 HttpOnly。
- 连续误输不会被锁号，如需要可后续加登录限流。

---

## 六、目录结构

```
kd-server/
├─ server.js                 服务端（HTTP 接口 + 静态页面 + 导出）
├─ reset-owner.js            重置主账号密码
├─ public/
│  └─ index.html             前端页面（登录 / 看板 / 账户管理）
├─ data/                     运行时自动生成：db.json + uploads/
├─ Dockerfile               容器化部署用
├─ render.yaml              Render 蓝图配置
├─ GITHUB-DEPLOY.md         部署总览（Render / 自建服务器）
├─ DEPLOY-RAILWAY-FLY.md     Railway / Fly.io 逐步部署
├─ fly.toml                 Fly.io 配置
├─ railway.json             Railway 配置
├─ 启动服务-Windows.bat
├─ 启动服务-Mac-Linux.sh
└─ package.json
```
