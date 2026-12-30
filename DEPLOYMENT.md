# Pabu 部署

Pabu 通过仓库根目录的 `pabu.sh` 管理安装、启停、更新和卸载。脚本会下载最新 Release 的源码包、安装依赖并启动服务。

## 运行要求

- Node.js 22 或更新版本
- curl 或 wget，以及 tar
- Linux 或 macOS
- 公网部署时配置 HTTPS 反向代理

## 一键安装

```sh
curl -fsSL https://raw.githubusercontent.com/mh567/pabu/main/pabu.sh | bash
```

默认安装到 `~/pabu`，访问地址为 `http://127.0.0.1:4001`。

指定安装目录：

```sh
curl -fsSL https://raw.githubusercontent.com/mh567/pabu/main/pabu.sh | PABU_DIR=/opt/pabu bash
```

安装脚本会：

1. 校验 Node 版本，低于 22 直接中止
2. 下载最新 Release 对应的源码包
3. 执行 `npm ci --omit=dev`
4. 从 `.env.example` 生成 `.env`
5. 启动服务

非交互安装不会覆盖已有安装目录。已有部署请改用 `./pabu.sh update`。

## 日常管理

```sh
cd ~/pabu

./pabu.sh start      # 启动
./pabu.sh stop       # 停止
./pabu.sh restart    # 重启
./pabu.sh status     # 状态、健康检查和进程信息
./pabu.sh logs       # 实时日志
./pabu.sh update     # 更新到最新版本
./pabu.sh uninstall  # 卸载（删除配置、数据库和同步数据）
```

日志写入 `logs/server.log`，依赖安装日志写入 `logs/npm-install.log`。

## 配置

管理后台地址为 `http://127.0.0.1:4001/admin`，首页不提供管理入口。首次访问会要求输入管理密码。

复制配置模板后按需修改：

```sh
cp .env.example .env
```

`.env` 常用项：

```sh
SERVER_HOST=127.0.0.1
SERVER_PORT=4001
```

完整选项见 `.env.example` 与 `server-config.example.json`。首次启动会生成管理员初始密码文件 `.admin-password.json`，默认弱密码 `admin123` 首次登录后必须修改。`.env`、`.admin-password.json`、`config.json` 和 `pabu.db` 由服务或安装脚本限制为仅当前用户可读写。

书签图标的共享服务端缓存保存在安装目录的 `.icon-cache/`，属于可重建数据，不必备份，服务只访问公网图标站点。浏览器另有设备本机缓存，清除浏览器站点数据会清掉这部分缓存。默认图标获取不需要注册或购买任何第三方服务，使用浏览器直连与本实例服务端缓存。第三方图标回退默认关闭；只有明确接受把公开站点 origin 交给供应商处理时，才在 `.env` 设置 `PABU_ICON_FALLBACK_PROVIDERS=google,duckduckgo` 或只选择其中一家。不会发送书签路径、查询参数或用户身份。

修改配置后执行 `./pabu.sh restart`。

## 开机自启

Linux systemd 环境：

```sh
sudo ./pabu.sh enable    # 安装并启动 systemd 服务
sudo ./pabu.sh disable   # 移除 systemd 服务
```

启用后可以直接使用 `systemctl status pabu` 和 `systemctl restart pabu`。macOS 请按 `./pabu.sh enable` 输出的 launchd 提示配置。

## 更新

```sh
cd ~/pabu
./pabu.sh update
```

更新流程：

1. 校验 Node 版本，不满足时停服前中止
2. 检查目标版本，有更新时停止服务并备份用户数据到 `/tmp` 下的临时目录
3. 下载最新 Release 源码
4. 替换程序文件
5. 恢复用户数据并执行 `npm ci --omit=dev`
6. 启动服务并确认应用就绪

以下文件在更新时保留：`config.json`、`.env`、`server-config.json`、`.admin-password.json`、`pabu.db`、`pabu.db-wal`、`pabu.db-shm`。已登录的浏览器不会因更新掉线。

### 更新恢复

新版脚本在程序替换和配置恢复完成后创建空目录 `.pabu-update-pending`。依赖安装、应用就绪检查和进程状态复核均通过后才移除它。遇到失败请检查 `logs/npm-install.log`、`logs/server.log` 或 systemd 日志，排除故障后在安装目录再次执行 `./pabu.sh update`。有标记时本次命令只恢复已复制的本地版本，停止服务、重新安装依赖并启动，跳过源码下载。成功后运行 `./pabu.sh status` 核对状态。正常同版本且无标记时，普通更新保留手动停服状态。

更新和恢复会按 `server-config/index.js` 解析的地址、端口与协议，连续两次核对 `/api/health` 的正常状态及时间戳、`/api/version` 的版本及发布日期。通配监听地址 `0.0.0.0`、`::` 分别使用 `127.0.0.1`、`::1`。HTTPS 沿用 Node 证书验证，需确保检查地址匹配证书且证书链受信。使用自定义 systemd 配置时，请确保管理脚本与服务的监听配置一致。

启动后的 HTTP 检查最多五轮，每轮两项请求共用一秒截止，轮间等待半秒，检查程序设八秒总截止。随后复核 systemd 活动状态或手动进程。失败返回非零并保留标记。普通 `start` 和全新安装沿用原启动流程。

从 0.8.15 首次升级时，旧脚本可能已复制新版本并在安装依赖或启动时失败，且没有留下标记。请先确认文件已完整替换、配置已恢复、上次更新进程已退出，且确实需要恢复服务。在实际安装目录使用同一运行账户执行以下命令。

```sh
./pabu.sh help
./pabu.sh retry-update
./pabu.sh status
```

先在帮助中确认已有 `retry-update`。此命令会主动停服、重新安装本地版本依赖并启动，适用于已确认的失败恢复。若再次失败，保留标记并在排除故障后运行 `./pabu.sh update`。若程序文件残缺或备份尚未恢复，先核对并还原完整安装与数据。请串行执行维护操作。

## 历史管理密码停服迁移

仅适用于知道准确原密码且正式登录无法保真提交的历史账户。可迁移范围包括非 ASCII 字符、首尾空格或水平制表符，以及换行、回车等登录头禁止的控制字符。普通 ASCII 原值只在内部含空格或水平制表符时仍可登录，请通过账户页改密。已有可用会话且能在表单中原样输入时，优先使用该会话。新密码为 12 至 72 位可见 ASCII（0x21 至 0x7E），大写、小写、数字、符号至少三类，禁止空格、中文和表情。同步口令沿用原规则。

1. 先结束临时传输，停止所有实例及自动拉起，核实实际停服。停机备份凭据、配置和数据库，备份仅限维护人员读取。使用同一安装目录、运行账户及相同配置环境，核对 ADMIN_PASSWORD_FILE 和 DB_FILE。旧版服务缺少进程锁，须单独核实已退出。
2. 在受控终端关闭录屏及输入记录。凭据须为当前用户所有、仅所有者可读写的普通文件。命令与新版服务通过凭据旁的 .lock 文件互斥，持锁期间保留该文件。命令仅处理已存在的库，按历史 72 字节上限核验原值。禁止把密码或其转义形式放入命令行参数、环境变量、日志、脚本或临时文件。
3. 原值能直接逐行输入时，运行 `node lib/migrate-admin-password.js`。等待隐藏提示，依次输入准确原密码、新密码和新密码确认。保留原有空格。普通模式按字面读取反斜杠。
4. 原值含换行、制表符等难以直接输入的字符时，改用 `node lib/migrate-admin-password.js --json-current`。仅在第一条隐藏提示中输入带双引号的单行 JSON 字符串。换行写作 `\n`，回车写作 `\r`，水平制表符写作 `\t`，双引号写作 `\"`，反斜杠写作 `\\`。原值首尾空格放在双引号内。命令只解码一次，按解码得到的完整原值核验。后两次按字面输入新密码及确认。
5. 成功后启动服务并用新密码重新登录，核对已发布内容及已有同步设备。管理会话和签发回执全部清除。

迁移失败时保持停服，核对路径、权限和数据库。事务中止会保留原凭据和原数据库记录。**凭据文件保留仅说明仍可核验原值。** 登录请求头的限制仍在。若事务已经提交、凭据替换失败，原管理会话和签发回执已经清除。排除文件系统故障后，仍用准确原值在停服状态下重新迁移，成功后再用新密码登录。若中断遗留 .tmp，确认进程已退出并隔离保管残留文件后再重试。禁止删除或置空现有凭据文件。

## 数据与备份

- `pabu.db`：管理员会话、导航版本、口令同步空间、邀请码及恢复回执
- `config.json`：服务发布的默认导航模板
- `.admin-password.json`：管理员口令哈希
- `.icon-cache/`：按公网 origin 共享的可重建图标缓存
- `transfers/`：文件分享的临时密文分片，不需要备份，服务启动时会清空
- 浏览器 IndexedDB `pabu-personal`：访客本地导航

停机后备份：

```sh
cd ~/pabu
tar -czf pabu-backup-$(date +%Y%m%d).tar.gz \
  config.json .admin-password.json .env server-config.json pabu.db
```

恢复后执行 `./pabu.sh restart`。文本与文件中转都是临时数据，元数据保存在运行进程内存中，文件密文分片保存在 `transfers/`，服务重启后会一起清除。文件中转默认单文件 64 MiB、总量 256 MiB，可用 `.env` 中的 `PABU_TRANSFER_MAX_FILE`、`PABU_TRANSFER_MAX_TOTAL`、`PABU_TRANSFER_MAX_ENTRIES` 和 `PABU_TRANSFER_CHUNK_SIZE` 调整。

实时传文件使用 WebRTC 直连，服务端只保存短期配对和信令，不落文件。公网部署必须使用 HTTPS，否则浏览器不会提供 WebCrypto 与 WebRTC。默认使用公共 STUN，ICE 会自动收集 IPv4 与 IPv6 候选；需要跨对称 NAT 时可自建 TURN，在 `PABU_RTC_ICE_SERVERS` 里填写地址，并用 `PABU_RTC_TURN_SECRET` 配置 coturn 的短期凭据密钥。静态用户名密码不会下发给客户端。直连失败后，文件符合中转大小限制时，发送方可手动选择加密中转。传输进度下方会显示候选对类型、RTT 与实时吞吐，局域网直连通常会显示为「局域网直连」。

普通直连与内存下载由 `PABU_RTC_MAX_FILE` 限制，默认 256 MiB。从 v0.10.27 起，服务端未设置协议和分流开关时自动启用 fixed 与自适应双连接。新装或升级均无需添加开关。升级保留已有配置，显式空值和无法识别的值仍按关闭处理。以下为默认协议以及新安装的落盘配置示例。

```dotenv
PABU_RTC_V2=fixed
PABU_RTC_DUAL=1
PABU_RTC_MAX_DISK_FILE=10737418240
```

上限单位为字节。旧实例若已指定普通上限但未指定落盘上限，会沿用原限制。两项均未指定时落盘默认 10 GiB。超过普通上限必须由新版接收端先选择磁盘位置，旧端或缺少保存选择器时不会占用接收席位。可用 `.rtc-v2-disabled` 停止新协商。中转限额保持独立。

双连接仅在 fixed 下生效。双方支持自适应时主路先发，持续低速并反复停顿时再尝试分流。副连接只使用直连候选，无法建立时继续走主路。设置 `PABU_RTC_DUAL=0` 可仅关闭分流，`PABU_RTC_V2=signal2` 仅启用可靠信令，`PABU_RTC_V2=0` 回退兼容模式。移除开关会恢复默认开启。配置调整请等待活动会话结束，再重启服务并刷新两端页面。旧版、批量、续传、普通下载和不足 32 MiB 的文件仍走单连接。

0.9.0 第六轮冻结快照的静态缓存为 56，只读包为 56-safe，兼容包为 56-compat，恢复包为 57。四套均已登记用于本地验证。部署前另核对实际发布台账。任何资源变化须换新代号并重跑完整集成。

PAB37 单载荷首批 66、66-safe、66-compat 和 67 已使用。前次工作线程恢复演练使用 71、71-safe、71-compat 和 72。静态玻璃及缓存恢复验证已使用 86、86-safe、86-compat 和 87。布局修复冻结为本地候选 96，预留 96-safe、96-compat 和 97 供后续演练。服务端须能按原始字节提供 public/core 下四份脚本及带版本查询的 URL。保留原分享页引用的根目录脚本。整套静态目录一起更新，禁止只替换 HTML 或清空用户存储。候选发布需另行冻结并复验。

升级中转文件上传及撤销时，先等待在途上传、领取和撤销结束，再更新服务端，随后整套切换静态资源和缓存版本。代理须透传 `X-Pabu-Upload`、`X-Pabu-Revoke` 和 `X-Pabu-Grant`，禁止记录这些请求头和初始化响应正文，禁止缓存初始化响应。服务端只在内存中保留元数据，重启将清空临时中转文件。历史记录仅在原内存仍存续时保留按码取消行为。

新服务为每次初始化分别签发上传及撤销凭据。旧页面缺少上传请求头时，分片和完成返回 403。请先结束其他传输并保存草稿，刷新后重新选择文件上传。新页面遇到旧服务缺少上传凭据时停止上传，有独立撤销凭据时尝试清理该实例。禁止降级为仅凭取件码写入。缺少有效撤销凭据的临时文件可能保留至过期。请等传输结束并保存草稿后再更新旧页。回退前先停止新上传并完成在途操作，配套回退服务与静态资源。旧服务仍按码删除，缺少实例隔离，切勿让新旧服务共用临时文件目录。

升级直连信令时，先等在途传输结束，再部署校验 `pairSeq` 的服务端，随后切换配套静态资源及缓存版本。旧服务忽略新增字段，混用期间缺少换人隔离。旧发送页可完成首次配对，换人后旧格式信令将收到 409。请在结束传输、保存草稿后更新页面并新建房间。验收时核对旧请求被拒绝且当前配对仍能收发。

## 反向代理与 HTTPS

Nginx 示例：

```nginx
server {
    listen 80;
    server_name nav.example.com;

    location / {
        proxy_pass http://127.0.0.1:4001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

登录 Cookie 的 `Secure` 标记由服务端根据 `X-Forwarded-Proto` 自动判断，经 HTTPS 到达时自动添加，纯 HTTP 部署自动省略。`COOKIE_SECURE` 仅用于覆盖自动判断，一般不需要修改。

## 健康检查

```sh
curl -s http://127.0.0.1:4001/api/health
# {"status":"ok","timestamp":"..."}
```

## 手动部署

不使用脚本时可以从 Release 页面下载对应 tag 的源码压缩包，解压后执行：

```sh
npm ci
./pabu.sh start
```

## 故障排除

```sh
./pabu.sh status        # 是否运行、健康检查、端口
./pabu.sh logs          # 启动失败原因
node --version          # 必须为 v22 或更高
lsof -i:4001            # 端口占用
```

启动失败时也可以直接在前台运行 `node server.js` 查看完整输出。
