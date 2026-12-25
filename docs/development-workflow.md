# Pabu 开发约定

- 仅在 `main` 分支开发，除非用户另行要求，不提交、不推送、不发布。
- 修改前检查 README、架构说明、当前工作记录及相关代码。
- 权限、同步和分享接口须通过实际 HTTP 流程验证。
- 完成后执行 `node --test tests/*.test.js`、相关 `node --check` 和 `git diff --check`。
- 变更功能边界时同步更新 README、架构说明和当前工作记录。
- 变更部署方式时同步更新 `pabu.sh`、`DEPLOYMENT.md` 和 README 部署章节，并对管理脚本执行 `bash -n` 检查。
- 发布前必须同步 `package.json`、`package-lock.json`（含根 packages 条目）、`version.json` 和 `CHANGELOG.json` 首条版本，Git tag 使用相同版本。`tests/release-version.test.js` 覆盖一致性、真实版本接口和连续两次更新的识别行为。

## 个人存储与静态入口

- 修改 public/index.html、navigation-schema.js、share-code.js、local-navigation.js、app.js、styles.css、admin.css 或 themes.css 后，执行 `node scripts/storage-shell.cjs` 更新首页标记和 public/sw.js 的完整性清单。该命令使用已有 esbuild，生成 public/core 下的 navigation-schema.js、share-code.js、local-navigation.js 和 app.js，连同首页内载荷一起逐项核验。发布白名单应包含四个新文件，原 public 根目录脚本仍保留。脚本同时从 public/admin.css 中的 `/* home */` 至 `/* /home */` 区段生成 public/home-controls.css，媒体条件写在起始标记的 home 后。共享控件修改源区段并核对生成文件，避免手改产物。首页样式失败回退由同一流程生成，各包同时读取 public/themes.css 中 `/* home controls */` 后的控件规则和 public/styles.css 中 `/* home touch */` 后的触屏规则。两段均延伸至文件末尾，其他样式应放在标记前。保持响应字节与构建产物一致，避免代理改写。开发清单版本由脚本的 development 指定。切换发布时另取新代号，并核对对应版本测试。禁止用同一缓存代号覆盖已发布的不同版本。
- 执行 `node --test tests/storage-version.test.js`。旧写入器夹具来自 7064d2a 的 public/local-navigation.js，只在隔离模拟中执行。生产目录只包含 public 资源。
- 在切换前保留已验证的整套静态目录和清单。执行 `node scripts/storage-shell.cjs --rollback tmp/pabu-readonly` 创建全新目录，父目录应已存在。只读版本使用独立缓存代号。需要应急回退时整体切换静态资源并核对入口及缓存，不单独覆盖脚本。恢复正常服务时使用完整的版本 2 兼容包并切换缓存代号。保留用户草稿及所有本地数据库，避免部署仅支持版本 1 的历史写入器。已打开页面需用户保存或导出后自行切换。

当前首页开发缓存为 242，恢复演练预留 243。此前开发缓存 236、230 和 224，分别预留 237、231 和 225。226 至 228、232 至 234、238 至 240、244 至 246 用于合成切换测试。

首页混版验收在下述授权隔离环境中运行 `node --test tests/browser/v3-upgrade.cjs`。需能读取本地 17fc1fa 的 Git 对象。从候选归档运行时将 PABU_GIT_ROOT 指向包含该对象的项目工作树，将 PABU_EVIDENCE 指向本次专用的空截图目录。测试核对实际入口、执行核心与首页模块摘要，延迟交付已取回的回环响应以验证真实超时。混版故障要分别注入首帧和挂载后的更新，核对实际可见书签及网格写入次数，另测隐藏、编辑、宿主替换和主动清理。

新版首页组件变更后执行 `node scripts/build-v3.mjs`，原型样式和壁纸位于 `public/v3`。更新 version.json 后执行 `node scripts/storage-shell.cjs` 同步首页版本。v0.10.5 候选缓存为 218，恢复演练使用 219。此前开发缓存为 212，恢复演练使用 213。v0.10.4 候选缓存代号为 188，恢复演练使用 189。此前开发缓存为 182，恢复演练预留 183。上轮开发缓存 176，恢复演练预留 177。此前开发缓存 170，恢复演练预留 171。此前开发缓存 164，恢复演练预留 165。此前开发缓存 158，恢复演练预留 159。此前开发缓存 152，恢复演练预留 153。v0.10.3 候选缓存代号为 150，恢复演练使用 151。开发缓存 148 和演练代号 149 已占用。开发缓存 146 和演练代号 147 已保留。开发缓存 144 和演练代号 145 已保留。开发缓存 142 和演练代号 143 已保留。v0.10.2 发布缓存代号为 140，恢复演练使用 141。开发缓存 138 和演练代号 139 已使用。v0.10.1 发布缓存代号为 136，开发缓存 134 和演练代号 135 已使用。v0.10.0 发布缓存代号为 132，回退与恢复演练使用 132-safe、132-compat 和 133。开发验收缓存 130 和恢复演练代号 131 已使用。

### B09 回退演练

在含有 7064d2a 完整 Git 对象的构建环境中，先生成开发清单并完成验证，再于同一隔离父目录生成三套副本。以下为本轮隔离演练命令，后续构建请使用新代号。54、54-safe、54-compat、55 及本地候选 56、56-safe、56-compat、57 已使用。PAB37 本地去重批次使用 61、61-safe、61-compat、62。单载荷批次使用 66、66-safe、66-compat、67。上一轮使用 71、71-safe、71-compat、72。73 至 85 留给模拟和诊断。前次使用 86、86-safe、86-compat、87。88 至 90 用于模拟。本轮布局初测使用 91，92 至 95 保留给演练。布局修复使用 96，回退和恢复演练预留 96-safe、96-compat、97。生成器写入前拒绝小于 66 的根路径代号。后续构建须替换目录和代号。

```sh
mkdir tmp/pabu-shell
node scripts/storage-shell.cjs --rollback tmp/pabu-shell/readonly 218
node scripts/storage-shell.cjs --compat tmp/pabu-shell/compat 218
node scripts/storage-shell.cjs --restore tmp/pabu-shell/normal 219
```

脚本在父目录创建 .pabu-v 开头的独占登记文件，已登记或构建中断的代号均需更换。跨构建机或跨目录仍需核对实际发布台账。归档每套目录外的 SHA-256 文件清单，逐项校验并确认兼容包与正常包的 app.js 和 local-navigation.js 一致。仅打包公开静态目录。保留历史只读包与本地数据库，禁止恢复旧写入器或强制刷新已有页面。演练覆盖离线中断、两级回退及恢复。真实工作线程切换和旧标签写入仍需授权隔离页验证。

## 治理浏览器回归的隔离页接入

保留原来的 Node 入口。运行真实用例前，由已获授权的测试宿主交付本次可独占使用并销毁的 Playwright 隔离上下文，每个上下文只含一个全新的 `about:blank` 页。只交付专用的临时上下文。用户窗口、默认或持久化上下文、普通空白标签均须留在宿主控制下。页面空白仅是接入检查之一，实际授权和上下文来源由宿主保证。

```sh
node --test tests/browser/site-editor.cjs
node --test tests/browser/sync-governance.cjs
```

- 命令行运行时，测试宿主可在该次命令的环境中将 `PABU_GOVERNANCE_PAGES` 指向可信本地 CommonJS 模块的绝对路径。该模块在测试进程内执行，可导出已授权 Page 对象数组，或导出异步函数 `(t, { count }) => pages`，按例交付恰好 count 个页面。模块应仅从宿主已获授权的隔离页资源取得页面。路径会作为代码加载，禁止使用不可信文件、调试地址或自动枚举用户标签。两个脚本由 Node 分进程执行时需要分别供页，页面对象不能通过 JSON 跨进程传递。
- 已经持有页面对象的 Node 宿主也可直接注册。下例在仓库根目录的同一进程运行，由宿主传入页面数组。保留旧的 `globalThis.pabuGovernancePages(t)` 预加载接入，优先采用同进程注册，其次读取显式模块。缺少提供器时在启动临时站点前报错。

```js
function registerGovernanceTests(authorizedPages) {
    const { registerAuthorizedPages } = require('./tests/helpers/governance-pages.cjs');
    registerAuthorizedPages(authorizedPages);
    require('./tests/browser/site-editor.cjs');
    require('./tests/browser/sync-governance.cjs');
}
```

站点编辑两例依次使用 2、1 页，首设备 1440 × 900。同步治理七例依次使用 2、1、1、2、2、1、2 页。其余初始视口为 1280 × 720，保留用例中的窄屏、横屏和桌面尺寸切换。两套合计 14 个独占上下文。每个上下文只交付一次。

文件级提供器须在首例执行前登记整组收尾钩子。配额用例在启动临时服务前核对 route 和 unroute 能力。正常路径与异常收尾均只解除本例注册的配置拦截函数。清理时通过页面业务方法收起同步对话框和无改动的布局编辑，核对策略结果、待确认请求、草稿和对话框输入。用例结束时核对临时站点来源和上下文独占状态，由用例在断言完成后通过正式离开确认处理自己的合成草稿，再归还已交付组，包括尚未使用的页面。传输或写入仍在进行、归属变化、其他标签加入时保留受影响的上下文并报告失败，其余上下文独立清理。未通过接入检查、未交付的资源由原宿主管理。禁止关闭共享浏览器、绕过防误关或强制刷新。

两套脚本以本例临时服务的 app.base 固定来源，后续管理导航按该来源解析。运行期仅使用适配器返回的句柄。页面、定位器、键盘及配置拦截在操作时核对原页、原上下文和独占状态，收尾开始即停止接受测试操作。清理在每步异步操作后重新核验。批量停用、同步上传、空间重置及其他保存任务尚在执行时，保留现场并报错。批量断言同时要求任务结束、列表解除阻塞、选择清空、目标行已停用。

同步治理七例在启动临时服务前核验页面的 on 和 off 能力。单项停用、启用和删除在点击确认前登记空间和动作。适配器按请求对象跟踪本例来源的对应 POST，匹配目标路径及启停方向后将保护交给该请求。收尾时仍未观察到匹配请求，保留现场。仅对应的 requestfinished 解除该笔占用，传输失败或回收时仍挂起均保留上下文，交付宿主核对。此处验证传输结束，业务成功仍以用例中的服务端状态和页面断言为准。

暂停新建用例要求授权页支持 evaluateHandle。用页面句柄保留原应用、弹层、邀请码输入节点及口令证明的引用，最终服务端核对返回后逐一比对。重查相同口令也会替换输入节点。仅原流程空闲且唯一输入框为空时正常关闭，句柄在成功和异常路径均释放。

删除空间用例完成业务断言后，核对断开原因、同步空闲和当前弹层，仅在两个指定口令框均为空且没有其他输入框时调用正式关闭方法，等待弹层移除及断开稳定。通用回收仍保护全部遗留输入框。

三处请求计数在回调时复核页面归属，只统计本例来源、指定路径的 POST。回收开始时停用回调并精确解除本例监听。首页显示后继续等待身份探测及本机同步恢复结束、存储可用且同步空闲，最多等待 30 秒。新建使用创建入口，已有空间使用比较入口，保留连接完成断言。

原页提前关闭时，仅回收仍为空的原上下文。已知宿主已销毁时直接结束。发现替代页、归属异常或核验失败时，由宿主接手现场。函数提供器多交付时只接收前 count 项，多余页面仍由宿主管理。宿主须在全程保持独占，适配器无法撤回已发出的操作，也无法识别两次检查之间发生又恢复的短暂接管。

无界面接入验证使用 `node --test tests/governance-pages.test.js`。该组以合成对象验证 Node 模块加载、九例初始分配、首个导航边界、失败提示和清理。实际页面交互需另行记录授权浏览器的运行结果。

### 授权无头 Chrome 本地复跑

以下入口仅适用于已获授权的全新临时配置。使用本机已安装的 Chrome、Node 22 和项目已有的 Playwright 及运行依赖。运行目录需要可写，临时目录中保留日志及合成下载。执行前阅读 agent-browser 技能及 `agent-browser skills get core`。这些套件使用 Playwright 的独占上下文、重启、路由和真实下载能力。每次使用新目录，不连接已有浏览器。已解包且具备依赖时，在包根目录直接执行后两行。

```bash
set -eu
work=$(mktemp -d)
mkdir "$work/suite"
shasum -a 256 $(cat tests/browser/sources.txt) > "$work/files.sha256"
COPYFILE_DISABLE=1 tar -czf "$work/suite.tar.gz" -T tests/browser/sources.txt
tar -xzf "$work/suite.tar.gz" -C "$work/suite"
ln -s "$PWD/node_modules" "$work/suite/node_modules"
cd "$work/suite"
shasum -a 256 -c ../files.sha256
node --test tests/browser-host.test.js tests/governance-pages.test.js
bash tests/browser/run-isolated.sh ../evidence
```

白名单 `tests/browser/sources.txt` 只列交付源码及验证所需文件，新增测试及辅助文件须同步登记。复跑脚本隔离 HOME、TMPDIR 和测试环境参数，通过回环代理限制、解析限制和请求检查隔离出站。每例由 installation.js 在专属目录内使用合成安装。按以下顺序检查四组结果。

* governance.log 共 9 例，核对站点编辑两例和同步治理七例。文件级预加载 governance-host.cjs，每次提供一个独占空白上下文给每名参与者。两组应分别签出归还 3 和 11 个上下文。
* position-focus.log 共 6 例，核对分类切换与滚动、引擎删除后的焦点、首次保存后的焦点，以及 320、390、1440 像素宽度下后台快捷入口和方向键对深滚动位置的恢复。
* business.log 共 22 例，含 390 和 1440 像素宽度下的新版导航备份可见性与焦点保留。导入后和首次保存失败时分别捕获 download，核对建议文件名，实际保存到 imported 和 initial 子目录的 pabu-navigation.json，分别比对原下载字节、Blob 和导航内容。引擎按 PAB-12 先更换默认再删除，核对完整顺序、地址、默认值、撤销及重载。配额失败由同库另一页检查原记录，原页直接重试。后台失效前后比对个人配置。停止同步核实原空口令框后关闭再重载。
* layout.log 共 8 个测试节点。两个主题各含一个父节点和冷暖两个子例，共 6 个节点，另有 PAB10 分类与结果间距、PAB11 临时引擎名称与输入空间各 1 个节点。两个主题的冷暖布局检查每组 1440 × 900、2000 条，核对十组各 1242 像素、content-visibility 为 auto、聚焦末项后高度稳定且末项可见。只作布局回归。

宿主检查请求、传输、输入、草稿、保存及页面归属，意外原生弹窗会被拒绝并记为失败。用例负责在成功路径处理自己的草稿。保护失败时保留相关上下文并报告错误，其余上下文独立归还。此时测试进程可能仍在等待，交付宿主核对现场及写入结果，再由原业务流程安全结束。禁止强关、删除活动配置、清认证来消除保护或将未退出进程计为通过。收发及性能使用各自专项。

### 收发浏览器专项复跑

沿用上节白名单打包、解包、核对摘要和链接本机现有依赖的步骤。在独立副本根目录运行以下命令。仅限用户授权的本机无头 Chrome 和合成数据，证据目录必须全新。无需旧快照或临时脚本。

```bash
set -eu
node --test tests/transfer-browser.test.js
bash tests/browser/run-transfer.sh ../transfer-evidence
node tests/helpers/transfer-audit.cjs ../transfer-evidence
shasum -a 256 -c ../files.sha256
```

* flows 运行 16 例，含等待过期、成功后再加入和发送方取消。direct 使用两个独立进程验证 16 MiB 直连，先按需加载 RTC 再安装原有计时器。fallback 通过同源取件框核对中转路径、提示和文件正文。终态在服务端保留期内再次加入应为 410，席位占用为 409。
* 每例使用独立 installation，Playwright 启动全新临时配置，限制网页代理和解析，STUN 指向本机回环。只向原生连接提交 IPv6 回环候选。双方核对成功的 UDP 候选对及可见回环地址，另一端可能显示本机绑定或隐藏地址。只证明同机通信。剪贴板由模拟对象接收，数据通道关闭模拟故障，凭据缺失通过拦截模拟旧端。
* 逐组核对日志、退出码和 events.jsonl。audit.log 汇总 18 例与 13 次真实下载的落盘长度及 SHA256。二进制和文本按合成数据逐字节检查，导航 JSON 与该页保存的完整配置比对。另核对副本再保存只请求一次授权和一次下载，三项兼容场景及取消各撤销一次，元数据及密文文件均已清理。
* 用例仅处理自己录入的原节点原值。完成下载验证后，通过继续取件确认清除本轮保留副本。回收前检查归属、所有框架、输入、传输、请求和离页监听。分片 PUT 的客户端仅使用状态码，测试旁读同一响应的 JSON 副本核对完成情况。遇到保护失败查看对应组的 events.jsonl，进程可能保留相关页面，须由原宿主核对现场并通过业务入口安全结束。禁止强关、清未知输入或把挂起计作通过。
* 只验证二维码图片生成、选址入口和离页事件，实机扫码、跨设备打开、真实弱网、系统选址写入和原生弹窗另验。
