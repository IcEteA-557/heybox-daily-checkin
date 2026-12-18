# 小黑盒每日任务（改进版）

基于 [yowiv08/heybox](https://github.com/yowiv08/heybox) 改进的小黑盒脚本：保留原仓库的领券、抢券、抽奖脚本，
重做了「每日签到 + 分享」的自动调度，并加上一套可以接入外部自检的体检模块。

## 本仓库改了什么

- **每日任务只签到 + 分享**：屏蔽了会发帖的「限时任务」和「游戏评价」任务（原仓库的 task 33 / 24），
  只保留签到和 3 个「分享到社交平台」任务。
- **随机时刻 + 系统定时**：每天由 `HeyboxPlan` 在 09:00–11:48 里随机挑一个时刻（秒也随机）注册一次性任务，
  分享时刻 = 签到时刻 + 4~7 分钟再注册一个一次性任务。到点由 Windows 任务计划程序触发，**进程不长睡**，
  关掉隐藏窗口也不影响执行。
- **失败兜底**：13:00 / 16:30 / 19:30 三个 `HeyboxCatchup` 任务，发现今天缺哪一步就补哪一步
  （签到后仍隔 4~7 分钟分享）；已经完成就只写一行日志、不碰接口。
- **登录态识别**：接口返回 `status=relogin` 或「请重新登录」时，日志写 `[EXPIRED]` 并在提交结果里标出来。
- **体检模块**：`health/` 下 40 条左右的规则，覆盖调度、凭证、接口、数据、环境五类；
  一条命令输出 `verdict` 和逐项明细，方便外部定时自检 / 推送。
- **其他**：分享 tap→success 之间的等待改为 2.5~7.5 秒随机；`heybox_sign.js` 结果文件补齐
  `userId / level / exp / 完整任务清单 / 错误分类` 字段。

原仓库的 `heybox_claim.js`（领券）、`heybox_rush.js`（抢券）、`heybox_roll.js`（抽奖）原样保留。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `heybox_sign.js` | 每日任务：签到 + 分享，支持 `HEYBOX_ONLY=sign/share` 单步执行 |
| `heybox_claim.js` / `heybox_rush.js` / `heybox_roll.js` | 原仓库的领券 / 抢券 / 抽奖 |
| `run_daily.js` | 调度入口：`--mode=plan\|sign\|share\|catchup`，状态机、锁、日志、奖励核对 |
| `run_daily.cmd` / `run_hidden.vbs` | 计划任务用的 cmd 入口与隐藏窗口包装 |
| `plan_day.ps1` | 注册当天的 `HeyboxSign-YYYYMMDD` / `HeyboxShare-YYYYMMDD` 一次性任务 |
| `setup_tasks.ps1` | 一次性建好 `HeyboxPlan` + `HeyboxCatchup-1/2/3` 四个每日任务 |
| `local-config.js` / `config.example.json` | 本地账号配置读取（`config.json` 不进版本库） |
| `health/config.js` | 任务名单、阈值、错误分类关键词、版本探测地址 |
| `health/collect.js` | 收集 state/日志/基线/历史、计划任务、磁盘、Node、版本探测 |
| `health/checks.js` | 全部体检规则 |
| `health/selftest.js` | 体检规则自测（构造数据跑几十个断言） |
| `check_daily_health.js` | 体检编排与输出（`--json` / `--quiet` / `--no-probe` / `--now=`） |
| `probe_state.js` | 只读探针：拉任务列表和签到状态，排查用 |

运行后会在 `logs/` 下生成：`daily.log`（UTF-8 日志）、`state.json`（当天状态与快照）、`baseline.json`（近 30 天基线）、
`health_history.json`（体检历史）、`result-sign.json` / `result-share.json`、`run.lock`。整个 `logs/` 不进版本库。

## 安装

需要 Node.js 22 或以上版本，以及 `npm install` 安装依赖（目前只有 `got`）。

## 配置账号

复制 `config.example.json` 为 `config.json`，把 `heybox_ck` 填成 App 请求里的 Cookie；或者直接设环境变量 `heybox_ck`（优先于配置文件）。

```json
{
  "heybox_ck": "pkey=xxx;x_xhh_tokenid=xxx;imei=xxx;device_info=xxx;os_version=9;dw=617;channel=heybox"
}
```

| 字段 | Android 来源 | iOS 来源 |
| --- | --- | --- |
| `pkey`、`x_xhh_tokenid` | 请求头 Cookie | 请求头 Cookie |
| `imei` | 查询参数 `imei` | 查询参数 `device_id` 原值 |
| `device_info` | 设备型号 | 设备型号 |
| `os_version` | 系统版本 | 系统版本 |
| `dw` | 屏幕宽度 | 屏幕宽度 |
| `channel` | 查询参数 `channel` | 没有该字段时省略 |

Cookie 可以用 Reqable 等抓包工具获取：保持小黑盒已登录，开启抓包后进入 **我 → 我的任务 → 我的钱包 → 明细**，
搜索 `api.xiaoheihe.cn`，在请求头 `Cookie` 里复制 `pkey` 和 `x_xhh_tokenid`。脚本走的是 App 接口（不是网页版），
网页版 Cookie 缺少 `x_xhh_tokenid`，登不进去。多账号用 `&` 或换行分隔。

> `config.json` 里的 `heybox_ck` 等价于账号密码，已加入 `.gitignore`，不要提交到公开仓库。

## 使用

```powershell
# 每日任务（签到 + 分享）
node heybox_sign.js

# 只签到 / 只分享
$env:HEYBOX_ONLY='sign';  node heybox_sign.js
$env:HEYBOX_ONLY='share'; node heybox_sign.js
```

`run_daily.js` 的四种模式：

| 模式 | 作用 |
| --- | --- |
| `--mode=plan` | 算今天的随机时刻、写 `state.planned`、调 `plan_day.ps1` 注册一次性任务；`--dry` 只打印不写，`--force` 重排 |
| `--mode=sign` | 只签到 |
| `--mode=share` | 只做 3 个分享任务 |
| `--mode=catchup` | 缺什么补什么（签到后仍隔 4~7 分钟分享），适合手动补跑或兜底任务 |

```powershell
# 立刻补一次；分享间隔可临时压短（默认 4~7 分钟）
$env:heybox_share_delay_min_ms='8000'; $env:heybox_share_delay_max_ms='8000'
node run_daily.js --mode=catchup
Remove-Item Env:heybox_share_delay_min_ms,Env:heybox_share_delay_max_ms
```

## Windows 自动调度

在仓库目录用 PowerShell 运行一次：

```powershell
node setup_tasks.ps1
```

它会注册四个每日任务，并删掉旧版留下的 `HeyboxCheckIn-P1..P4`：

| 任务 | 时间 | 动作 |
| --- | --- | --- |
| `HeyboxPlan` | 08:45 | `node run_daily.js --mode=plan` |
| `HeyboxCatchup-1/2/3` | 13:00 / 16:30 / 19:30 | `node run_daily.js --mode=catchup` |

`HeyboxPlan` 每天再注册两个一次性任务 `HeyboxSign-YYYYMMDD`、`HeyboxShare-YYYYMMDD`，到点由
`wscript.exe run_hidden.vbs --mode=sign|share` 隐藏窗口执行；一次性任务开了「错过后尽快运行」与 15 分钟超时，
3 天前的一次性任务会被自动清理。

- 计划任务会调用 `run_daily.cmd`，所以 **`node` 必须在系统 PATH 里**。
- 手动触发规划：`schtasks /Run /TN HeyboxPlan` 或 `node run_daily.js --mode=plan --force`。
- 日志在 `logs\daily.log`（UTF-8）。

## 体检（给外部定时自检用）

```powershell
node check_daily_health.js             # 文本报告
node check_daily_health.js --json      # 机器可读，JSON version 2
node check_daily_health.js --quiet     # 只看退出码
node check_daily_health.js --no-probe  # 跳过应用宝版本探测
node check_daily_health.js --now=2026-12-15T09:30:00  # 钉住时间复现
```

退出码：`0` = 正常或待跑（pending），`1` = 异常（abnormal），`2` = 体检自身出错。结论口径：

- `normal`：今天签到 + 分享都完成，且没有 warn/fail；
- `pending`：还没到 22:10，今天仍在正常窗口内（不推送）；
- `abnormal`：任意一项 warn/fail，或过了 22:10 还没完成；
- `error`：体检脚本自身崩溃。

规则分五组（共 40 条左右，完整列表见 `health/checks.js`）：

- **S 调度**：四个常驻任务存在且启用、动作参数正确、能算出下次运行时间、10:00 后有当天规划、
  计划时刻过了 20 分钟没执行、当天一次性任务缺失或上次结果失败、22:10 前完成、状态文件没跨两天以上残留、
  锁健康、失败次数/重复执行次数；
- **C 凭证**：`relogin`/「请重新登录」、封禁/限制/频繁类文案、基线与当天账号 ID 不一致；
- **A 接口**：HTTP 错误、业务 status 失败、每日任务清单增删（脚本不处理的新增任务只提示 info）、
  签到任务消失、应用宝最新版本领先当前 `appVersion`（提示用，不算故障）、网络类错误；
- **D 数据**：余额为 0、余额比基线掉超过 1000 且 30%、连签从 >1 掉回 1、完成但没给币、
  奖励比文案少、完成任务没有奖励文案、成功执行没解析出 +H 币、等级/经验倒退；
- **E 环境**：`state.json` 能解析、Node 版本、磁盘剩余、时区 UTC+8、系统时间没倒退、
  上次体检心跳超过 150 分钟、日志目录可写。

阈值集中在 `health/config.js` 的 `THRESHOLDS`：22:10 截止、10:00 规划检查点、20 分钟逾期宽限、3 次重试、2 次重复、
90 分钟锁、5G/2G 磁盘、150 分钟心跳、1000+30% 掉币、Node 18。改完跑 `node health/selftest.js`（当前 41 项断言全过）。

数据文件路径可以用 `HEYBOX_STATE_FILE` / `HEYBOX_LOG_FILE` / `HEYBOX_BASELINE_FILE` / `HEYBOX_HEALTH_HISTORY` /
`HEYBOX_LOCK_FILE` 覆盖，方便在临时目录里测试。

## 原仓库其他脚本

| 脚本 | 功能 | 命令 |
| --- | --- | --- |
| `heybox_claim.js` | 分页读取普通游戏券，刷新会话并领取可领券 | `npm run heybox_claim` |
| `heybox_rush.js` | 发现限时券、解析开抢时间、预热会话和并发抢券 | `npm run heybox_rush` |
| `heybox_roll.js` | 发现抽奖活动、完成关注和分享、参与抽奖并查询盒券 | `npm run heybox_roll` |

抢券设置（`heybox_rush.js` 的 `CONFIG`）：`targets` 指定 `act_id:pool_id`；`rushAt` 指定北京时间；
`prewarmMs` 预热提前量、`windowBeforeMs`/`windowAfterMs` 请求窗口、`intervalMs` 轮次间隔、`maxRounds` 最大轮数、`parallel` 并发。

## 常见问题

**登录态过期怎么办？** `heybox_sign.js` 会返回 `status=relogin` 或「请重新登录」，日志出现 `[EXPIRED]`，
体检的 C1 也会报异常。重新用抓包工具拿一次 `pkey` 和 `x_xhh_tokenid`，更新 `config.json`（或环境变量）即可。

**商店版本比脚本新会影响打卡吗？** 不会直接导致失效。脚本走 App 接口，请求里的 `version/build` 来自启动时
`requestHkey` 返回的值，不是写死的；商店版本领先只作为体检里的 info 提示。真正的风险是接口/签名改版、
第三方 hkey 服务不可用、强制升级或风控。

**风控提示**：这类自动化脚本违反小黑盒用户协议，可能被以「使用非法工具或第三方客户端登录」限制账号。
本仓库屏蔽了发帖/评价任务以降低留痕，但不代表零风险，请自行评估是否使用。

## 免责声明

本项目仅供学习与个人使用，与小黑盒官方无关。使用本脚本产生的一切后果由使用者自行承担，请遵守目标服务的用户协议。

## 致谢

- 原项目：[yowiv08/heybox](https://github.com/yowiv08/heybox)
- 以及它依赖的 `got`、Node.js 生态。
