# 实时文件传输候选验证

## A 对照条件

本地基线为 v0.10.18，提交 e1b48411bf457b1c67b6235b98793f4d255e9eb8，缓存 628。隔离分支 kettu/pabu-p2p 起始暂存、工作区及未跟踪差异均为空。白名单按开发流程分别从原版和诊断版构建。诊断版缓存 634，恢复 635，演练 636 至 638。既有 Node 22.23.1、arm64、Chrome 157.0.8103.39，独立双进程、经典首页、合成文件、回环 STUN，无 TURN。初始矩阵由 node scripts/test-matrix.cjs 生成，全部业务与补充项重新取证。

用 tests/browser/rtc-throughput.cjs 的固定 16 MiB 输入。仅在授权隔离宿主运行。每对随机决定原版或诊断版先跑，串行执行 30 对，每次使用新 home、runtime、direct 目录，按 run-transfer.sh 的环境传参。日志放在 sample-base-序号 或 sample-diag-序号 下的 run.log，沿用 direct/events.jsonl 与下载副本。pairs/order 逐行记录 base-序号 或 diag-序号。用 node tests/helpers/rtc-pairs.cjs 证据根目录 检查每轮双页归还、回环、实际下载和字节一致性。固定发送方向，测点击至下载副本保存时间。单机无系统选址，不能据此推断公网直连率、磁盘吞吐或线路流量。

主指标按配对轮次计通道打开，按手动开始计完成、失败、取消、未知。候选建连 P95 退化不超过 10%，目标高时延磁盘有效吞吐中位数至少提高 10%，局域网下降不超过 5%。磁盘有效吞吐的分母为首片至关闭时间。下载与关闭分列。窗口正确性独立判定，未核码、未准备、登记不明均禁止发送正文。字节差异、混轮、误报、超预算、擅自暂存和无法退出都判失败。无跨网及分组区间证据时不作性能放行。

## 复现入口与测点

- node --test tests/rtc-baseline.test.js 使用真实会话模块和隔离 HTTP。人工时钟第 570 秒加入，旧接收者离开后新队列从 2 开始，重复投递仍入队。重复回执返回 410，关闭后 61 秒清理再查为 404。HTTP 另测候选先到和忽略首个响应后重投，依次收到 2、3、4。模拟临期没有使用真实 TURN 分配。
- tests/rtc-review.test.js 的 A03 挂起第一笔写入，旧协议持续接纳 5 MiB。A02 与 A04 覆盖缺失统计、路径变化、倒退时钟与重叠等待。只在本地显式调用 RtcTransfer.diagnostics() 取得当前轮次的相对毫秒、首末及曾用路径、有效字节与写入峰值。等待主因依次为暂停、连接、额度、本地缓冲、读取和发送，重叠时长另记。旧端没有额度。双方不对减时钟。
- A05 的包调度模型用种子 73，每包 1200 字节。默认 100 Mbit/s、RTT 120 ms、独立损失 5%。突发模型坏态必丢，坏转好概率 0.2，好转坏按目标损失率折算。乱序样本另延迟 50 ms，按到达时刻落后此前最大时刻计数。1 Mbit/s 为回程单独模型。慢盘模拟 1 MiB/s，每 MiB 可停顿 500 ms。模型无 SCTP 重传、协议头或真实线路测点，不能计作 R16 实机通过。

30 对随机交替初筛均完成。60 次 16 MiB 下载逐字节相同，两页均回收。原版和诊断版的中位数分别为 315 ms 和 319 ms，逐对差值的中位数为增加 7.5 ms。同期有 Node 回归负载，未交换设备角色，不能据此确认采样开销。首次目录布局错误被宿主拒绝，随后沙箱禁止监听，按规定分开 runtime 与 direct 并在授权回环环境重跑。首轮 Node 有 9 项缺少模拟时钟，两个 VM 补入 performance 后原例及回归通过。

## B 可靠信令

缓存 640，恢复 641，合成切换 642 至 644。tests/rtc-v2.test.js 和 tests/rtc-review.test.js 的 B 组覆盖能力交集、代次、序号、确认丢失、临期、队列上限、取消与回执争用。隔离 HTTP 用人工时钟核实 61、119、121、179 秒后的结果与回执重提，181 秒为未知。旧页面用无能力的 HTTP 请求模拟，真实客户端用 PABU_RTC_V2=signal2 单独跑经典首页回环。保持旧传输流程，未对真实中继或运营商网络作验证。

首轮构建误改历史夹具引用，另有旧控制与描述报文多发 generation。恢复原始对象号并仅向已协商的配对携带代次。存储回归加入缓存 628 和 634。不得批量替换 Git 对象内的数字。

## C 首版复跑

发布版本保持 0.10.18。开发缓存 646，恢复 647，合成切换 648 至 650。静态包用 node scripts/build-v3.mjs 和 node scripts/storage-shell.cjs 生成。项目默认不启用新能力。手动核对、接收准备及开始登记通过后才允许读文件。开发端仅在合成服务启用 fixed。

按 docs/development-workflow.md 的白名单归档与授权隔离要求运行。先执行 run-transfer.sh 和独立审计，检查所有退出码、下载内容、事件与页面回收。追加场景复用 run-transfer.sh 的 env -i 参数、回环 ICE、独占宿主和白名单副本。每个场景重新创建 home、runtime、direct 空目录，OUT 指向 direct，TMPDIR 指向同级 runtime。下面的变量只传给该次测试进程。

|命令|追加环境|检查|
|---|---|---|
|node --test tests/browser/rtc-throughput.cjs|PABU_RTC_V2=fixed|16 MiB 下载逐字节及结果|
|同上|另传 RTC_OLD_SIDE=sender 或 receiver，PABU_GIT_ROOT 指向含基线对象的本地仓库|取基线 RTC 脚本与新端配对，检查实际实现及旧流程|
|node --test tests/browser/rtc-fixed.cjs|PABU_RTC_V2=fixed，RTC_LAYOUT=1，RTC_DELAY=3，RTC_PAGE 取 /、/share、/classic/、/classic/share|两页核码、零提前读取、四档与断点、模拟选址、浏览器私有文件系统写入关闭及逐字节回读|
|同上|PABU_RTC_V2=fixed，RTC_SIZE 分别取 1、16383、16384、16385、1048576、67108864、268435456|边界与峰值。未指定 RTC_DELAY 时不加延迟|
|node --test tests/browser/rtc-recovery.cjs|PABU_RTC_V2=fixed，RTC_FAULT 分别取 disconnect、first、receipt|手动重配，首块错误，已登记后丢响应，延迟 start，回执丢响应再核实|
|node --test --test-name-pattern='^transfer replace$' tests/browser/transfer-flows.cjs|PABU_RTC_V2=fixed|依次将 replace 换为 manual、consent、refuse、independent、cancelUpload、afterSuccess、senderCancel，每例单独核对回收|
|node --test tests/browser/rtc-fallback.cjs|PABU_RTC_V2=fixed|配对暂存、领取与下载|

RTC 私有文件系统用例通过测试替身返回本次合成 origin 的可写流，不能代表系统文件选择器或真机。普通兼容路径配置失败只查询容量，保留原二次确认。仅直连配置不可协商时停止。初轮 slow 场景沿用了局域网路径文案，在断言后未正常回收，原隔离宿主保留。改为匹配设备直连后，新副本先单例再整套复测。停滞、延迟回调、额度和丢响应另见 tests/rtc-review.test.js 与 tests/rtc-v2.test.js。

### 退出和回退

不向现网发布。隔离切换可按原版本、signal2、fixed 的顺序创建不同测试安装。问题出现时停止新配对启用相应能力，保留原服务处理现有房间及结果。当前开关在进程启动时读取，单进程重启会丢失房间和结果，需先排空，不能承诺热回退。入口、脚本、缓存清单与压缩件整包恢复。只读、兼容、恢复副本按开发流程重新生成，保留原页面及用户草稿。未验证真实中继、跨网、系统选址、其他浏览器与移动真机。D 和 E 不进入本候选。
