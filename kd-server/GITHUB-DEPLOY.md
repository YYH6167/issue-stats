# 用 GitHub 部署这个系统

先讲结论：**GitHub 本身只能托管代码，不能运行 Node 服务**。`GitHub Pages` 只能放纯静态网页，
没有后端、没有数据库，放上去又会退化成「各人数据各存各的浏览器」，多人共用做不到。

所以「用 GitHub 搭建」正确姿势是：**代码放 GitHub，运行交给托管平台或你自己的服务器**。
仓库里已经放好了 `Dockerfile`、`render.yaml`、`.gitignore`，下面三个方案按需要选。

---

## 方案 A：GitHub + Render（最省事，适合先跑起来）

1. 在 GitHub 新建一个 **Private** 仓库（不要公开，虽然仓库里没有数据，但没必要公开）。
2. 把本目录（`kd-server/`）整体推上去：

```bash
git init
git add .
git commit -m "init: 快递问题统计系统"
git remote add origin https://github.com/<你的账号>/kd-issue-server.git
git push -u origin main
```

（不想用命令行，也可以在仓库页面点 `Add file → Upload files` 把整个目录拖进去。）

3. 打开 <https://render.com> 用 GitHub 登录 → `New +` → `Blueprint` → 选中这个仓库。
   Render 会读 `render.yaml` 自动建服务，关键两行是：
   - `DATA_DIR=/data`
   - 挂一块 1GB **Persistent Disk** 挂到 `/data`
4. 部署完成后拿到形如 `https://kd-issue-server-xxxx.onrender.com` 的地址，浏览器打开即是登录页。

**要注意的坑**
- Render 免费实例会休眠（闲置约 15 分钟），首次访问要等 30～60 秒唤醒；
- **免费实例没有持久磁盘，重启后 `db.json` 和图片会丢**。真正要用必须选带 Disk 的 Starter 套餐（约 $7/月），`render.yaml` 里已按这个配置写。
- 国内直连 Render 速度一般，偶尔需要代理；团队都在国内的话，优先方案 B。

---

## 方案 B：GitHub + 自己的云服务器（最稳、国内最快，推荐）

1. 代码照样推到 GitHub。
2. 云服务器（阿里云/腾讯云 1 核 2G，装 Node.js 18+）上：

```bash
git clone https://github.com/<你的账号>/kd-issue-server.git
cd kd-issue-server
PORT=3000 nohup node server.js > server.log 2>&1 &
```

3. Nginx 反代 + HTTPS（推荐，不然密码明文传输），配置见 `README.md` 第二节。
4. 以后更新：服务器上 `git pull` 后重启进程即可；数据在 `data/`，**拉代码不会覆盖数据**。

用 systemd 守护（崩了自动拉起）：

```ini
[Unit] Description=kd issue server
[Service]
WorkingDirectory=/opt/kd-issue-server
ExecStart=/usr/bin/node server.js
Environment=PORT=3000
Restart=always
[Install] WantedBy=multi-user.target
```

---

## 方案 C：GitHub + Railway / Fly.io（自动部署，按量付费）

- **Railway**：New Project → Deploy from GitHub repo，加一个 Volume 挂到 `/data`，设 `DATA_DIR=/data`。
- **Fly.io**：仓库里有 Dockerfile，`fly launch` 后 `fly volumes create kd_data`，再在 `fly.toml` 里挂到 `/data`。

两者都支持「push 即自动重新部署」，但也都要加持久卷，否则同样丢数据。

---

## 常见问题

**Q：能不能只用 GitHub Pages，不要后端？**
不能。Pages 只有静态文件，没有接口和存储；要多人共用必须有一台跑 Node 的服务器或托管平台。

**Q：把 `data/` 提交到仓库行不行？**
不行。`.gitignore` 已排除 `data/`，里面是账号哈希和客户单号图片，属于敏感数据，不要进 Git。

**Q：Render 重新部署会丢数据吗？**
只要挂了持久盘（`/data`）就不会；没挂盘就是每次部署清空。

**Q：域名怎么换成自己的？**
Render：Settings → Custom Domain；自建服务器：Nginx `server_name` 换成你的域名，再配证书。
