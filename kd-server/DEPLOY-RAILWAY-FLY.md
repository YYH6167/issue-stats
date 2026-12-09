# 第三条线路：GitHub 存代码 + Railway / Fly.io 自动部署

代码 push 到 GitHub，平台自动构建 `Dockerfile` 并上线，给你一个公网域名。
**关键就一件事：必须给容器挂一块持久盘挂到 `/data`**，否则每次重新部署，`db.json` 和图片都会被清空。

仓库里已经准备好：`Dockerfile`、`railway.json`、`fly.toml`、`.dockerignore`、`/api/health` 健康检查接口。
你只需要选一个平台。

---

## 零、先把代码推到 GitHub（两个平台都要）

```bash
cd kd-server
git init
git add .
git commit -m "init: 快递问题统计系统"
git branch -M main
git remote add origin https://github.com/<你的账号>/kd-issue-server.git
git push -u origin main
```

`.gitignore` 已排除 `data/`，账号和单号图片不会进 Git。
不想用命令行：GitHub 仓库页 → `Add file` → `Upload files`，把整个 `kd-server/` 目录拖上去。

---

## 方案 1：Railway（最省事，推荐先用这个跑通）

**费用**：注册送少量试用额度，之后按 Hobby 套餐约每月 5 美元计费（含持久卷），以官网为准。

1. 打开 <https://railway.com>，用 **GitHub 账号登录**。
2. `New Project` → `Deploy from GitHub repo` → 选中 `kd-issue-server`。
   Railway 会自动识别根目录的 `Dockerfile` 和 `railway.json`（构建命令、健康检查 `/api/health` 都已配好）。
3. **加持久卷（必须做）**：项目画布右上 `New` → `Volume` → 创建后点它，把 **Mount Path 设为 `/data`**，
   再把它连到你的服务（Railway 会提示 `Attach to service`）。
4. **设环境变量**：服务 → `Variables` → 新增 `DATA_DIR` = `/data`（`PORT` 不用设，Dockerfile 里已是 3000）。
5. **生成域名**：服务 → `Settings` → `Networking` → `Public Networking` → `Generate Domain`，
   形如 `https://kd-issue-server-production.up.railway.app`。
6. 打开域名 → 出现登录页 → `admin / 123456` → 立刻改密码。

**更新流程**：本地改完 `git push`，Railway 自动重新构建部署；`/data` 里的数据不受影响（前提是卷已挂好）。

**验证持久化**：随便录一条带图片的记录 → 在 Railway 里点 `Redeploy` → 刷新页面，记录和图片还在，就说明卷挂对了。

**备份**（可选）：
```bash
railway link          # 选择该项目
railway ssh -- tar czf - /data > kd-backup-$(date +%F).tar.gz
```

---

## 方案 2：Fly.io（香港机房，国内访问更快）

**费用**：按量计费（1 台 shared-cpu-1x / 256MB + 1GB 卷，通常每月 2～4 美元量级），需绑国际信用卡。

```bash
# 1. 安装并登录（Windows 用 PowerShell 版安装脚本，见 fly.io/docs）
curl -L https://fly.io/install.sh | sh
fly auth signup          # 或 fly auth login

# 2. 在 kd-server 目录里创建应用（fly.toml 已存在，改成你自己的 app 名）
#    先把 fly.toml 里的 app = "kd-issue-server" 改成唯一名字，例如 kd-issues-<你的缩写>
fly apps create kd-issues-你的名字

# 3. 建持久卷（名字必须是 fly.toml 里的 kd_data）
fly volumes create kd_data --region hkg --size 1

# 4. 部署
fly deploy

# 5. 打开
fly open
```

`fly.toml` 里已配好：
- `primary_region = "hkg"`（香港，国内延迟最低；也可以改 `nrt` 东京 / `sin` 新加坡）
- `internal_port = 3000`、`force_https = true`
- `[env] PORT=3000、DATA_DIR=/data`
- `[[mounts]] source=kd_data → /data`
- `auto_stop_machines = "stop"`：没人访问时机器会停，省费用，首次访问有几秒冷启动

**更新**：`git push` 只是存代码，Fly 不会自动跟随 GitHub，需要在本机 `fly deploy`；
想让 push 自动部署，在 GitHub 仓库加 Actions（`.github/workflows/fly.yml`）：

```yaml
name: Deploy to Fly
on:
  push:
    branches: [main]
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: superfly/flyctl-actions/setup-flyctl@master
      - run: flyctl deploy --remote-only
        env:
          FLY_API_TOKEN: ${{ secrets.FLY_API_TOKEN }}
```

（`fly tokens create deploy -x 999999h` 生成 token，填到仓库 Settings → Secrets → `FLY_API_TOKEN`。）

**备份**：
```bash
fly ssh console --command "tar czf - /data" > kd-backup.tar.gz
```

**常用排查**
- `fly logs`：看启动日志、报错
- `fly status`：看机器和卷状态
- `fly ssh console`：进容器看 `/data` 里有没有 `db.json`（没有就是卷没挂上）

---

## 两个平台怎么选

| | Railway | Fly.io |
|---|---|---|
| 上手难度 | 最低，网页点几下 | 需要命令行 |
| 国内访问 | 一般（默认美区节点） | 更好（可选香港/东京） |
| 计费 | 月付套餐 | 按量计费，闲置自动停机更省 |
| 自动跟随 GitHub | 是 | 需要加 Actions |
| 持久卷 | 画布上挂 Volume | `fly volumes create` |

**建议**：先 Railway 把流程跑通、确认功能没问题；团队主要在国内、对速度敏感，再迁到 Fly 香港区（数据目录整包拷过去即可）。

---

## 通用注意事项

1. **卷没挂 = 数据会丢**。上线第一件事：录一条记录 → 重新部署 → 看数据还在不在。
2. **HTTPS**：两家都自动签发证书；不要在公网用 HTTP，密码会明文传输。
3. **备份**：`/data` 里是 `db.json` + `uploads/`，定期拉一份下来，别只依赖平台。
4. **主账号密码**：上线后立刻改；忘记可在容器里执行 `node reset-owner.js 新密码`（Fly：`fly ssh console`；Railway：`railway ssh`）。
5. **多人同时用**：服务的文件存储是单进程写 JSON，几十人以内、每天几百单完全够用；如果以后量大，再换 PostgreSQL + 对象存储。
