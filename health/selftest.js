#!/usr/bin/env node
// 体检规则自测：用构造的 ctx 直接跑 buildChecks，覆盖正常/各种异常。
// 运行：node health/selftest.js   （退出码 0=全过）
const fs = require("fs");
const os = require("os");
const path = require("path");
const { buildChecks } = require("./checks");
const { TASKS } = require("./config");

let failed = 0;
let passed = 0;

function assert(condition, name, extra) {
  if (condition) {
    passed += 1;
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

function checkOf(checks, id) {
  return checks.find((c) => c.id === id);
}

function statusOf(checks, id) {
  return checkOf(checks, id)?.status;
}

function tasksFixture(overrides = {}) {
  return {
    ok: true,
    list: TASKS.map((spec, index) => ({
      name: spec.name,
      exists: true,
      enabled: true,
      state: "Ready",
      nextRun: "2026-12-15 13:00:00",
      lastRun: "2026-12-14 10:39:00",
      lastResult: 0,
      action: `wscript.exe run_hidden.vbs --mode=${spec.mode}`,
      ...(overrides[spec.name] || {}),
    })),
  };
}

function baseCtx(overrides = {}) {
  const now = new Date("2026-12-14T16:30:00");
  const state = {
    date: "2026-12-14",
    signOk: true,
    shareOk: true,
    attempts: [],
    failures: [],
    planned: { date: "2026-12-14", signAt: "2026-12-14T10:39:23", shareAt: "2026-12-14T10:44:54" },
    snapshot: {
      heyboxId: "12345678",
      nickname: "test_user",
      coin: 34355,
      level: 17,
      exp: 12345,
      streak: 551,
      appVersion: "1.3.404",
      build: 1159,
      tasks: [
        { id: "sign", title: "签到", type: "sign", state: "已完成" },
        { id: "1", title: "分享任意帖子到社交平台", type: "share", state: "已完成" },
      ],
      completed: 4,
      total: 4,
    },
    warnings: [],
    lastCoin: 34355,
  };
  return {
    now,
    today: "2026-12-14",
    hm: "16:30",
    state,
    stateParse: { ok: true, value: state },
    fresh: true,
    planned: state.planned,
    tasks: tasksFixture(),
    env: { node: "v24.15.0", nodeMajor: 24, timeZone: "Asia/Shanghai", offsetMin: 480, diskFreeGB: 100, logWritable: true, nowLocal: "2026/12/14 16:30:00" },
    baseline: { days: { "2026-12-13": { ...state.snapshot, coin: 34255, streak: 550 } } },
    prev: { date: "2026-12-13", snapshot: { ...state.snapshot, coin: 34255, streak: 550 } },
    latestVersion: { status: "ok", latest: "1.3.405" },
    log: { lines: [], found: true },
    history: { runs: [{ at: "2026-12-14T15:30:00.000Z", verdict: "normal" }] },
    lockFile: path.join(os.tmpdir(), `heybox-health-selftest-${process.pid}.lock`),
    ...overrides,
  };
}

function runCase(name, ctx, expect) {
  const checks = buildChecks(ctx);
  for (const [id, status] of Object.entries(expect)) {
    assert(statusOf(checks, id) === status, `${name} · ${id} 应为 ${status}，实际 ${statusOf(checks, id)}`, checkOf(checks, id)?.detail);
  }
}

console.log("体检规则自测");

// 1. 一切正常
runCase("正常", baseCtx(), {
  "S1.tasks": "pass",
  "S4.plan": "pass",
  "S5.signOverdue": "pass",
  "S8.deadline": "pass",
  "S9.staleState": "pass",
  "C1.relogin": "pass",
  "C2.risk": "pass",
  "A2.apiStatus": "pass",
  "D1.coin": "pass",
  "D2.coinDrop": "pass",
  "D4.noCoin": "pass",
  "E1.state": "pass",
});

// 2. 过截止时间还没跑完
{
  const ctx = baseCtx({ now: new Date("2026-12-14T22:30:00"), hm: "22:30" });
  ctx.state.shareOk = false;
  ctx.state.signOk = true;
  runCase("过截止未完成", ctx, { "S8.deadline": "fail", "S6.shareOverdue": "fail" });
}

// 3. 计划时刻过了 20 分钟还没签到
{
  const ctx = baseCtx({ now: new Date("2026-12-14T11:10:00"), hm: "11:10" });
  ctx.state.signOk = false;
  ctx.state.shareOk = false;
  runCase("签到超时", ctx, { "S5.signOverdue": "fail", "S8.deadline": "pass" });
}

// 4. 10:00 后仍无规划
{
  const ctx = baseCtx({ now: new Date("2026-12-14T10:30:00"), hm: "10:30" });
  ctx.planned = null;
  ctx.state.planned = null;
  ctx.state.signOk = false;
  ctx.state.shareOk = false;
  runCase("没有规划", ctx, { "S4.plan": "fail" });
}

// 5. 常驻任务被禁用 + 动作参数错
{
  const ctx = baseCtx();
  ctx.tasks = tasksFixture({ "HeyboxCatchup-2": { enabled: false, state: "Disabled" }, "HeyboxPlan": { action: "wscript.exe run_hidden.vbs --mode=sign" } });
  runCase("任务被禁用", ctx, { "S1.tasks": "fail", "S2.action": "fail" });
}

// 6. 规划刚出来、签到时刻还没到（回归 2026-12-15 09:00 误报：一次性任务在查询名单里就不该判缺失）
{
  const ctx = baseCtx();
  ctx.state.signOk = false;
  ctx.state.shareOk = false;
  ctx.now = new Date("2026-12-14T10:20:00");
  ctx.hm = "10:20";
  ctx.tasks.list.push(
    { name: "HeyboxSign-20261214", exists: true, enabled: true, state: "Ready", lastResult: 267011 },
    { name: "HeyboxShare-20261214", exists: true, enabled: true, state: "Ready", lastResult: 267011 }
  );
  runCase("签到时刻未到", ctx, { "S7.oneshot": "pass", "S5.signOverdue": "pass", "S6.shareOverdue": "pass" });
}

// 7. 当天一次性任务缺失
{
  const ctx = baseCtx();
  ctx.state.signOk = false;
  ctx.state.shareOk = false;
  ctx.now = new Date("2026-12-14T10:40:00");
  ctx.hm = "10:40";
  ctx.tasks.list.push(
    { name: "HeyboxSign-20261214", exists: true, enabled: true, state: "Ready", lastResult: 267011 },
    { name: "HeyboxShare-20261214", exists: false, enabled: false, state: "", lastResult: 0 }
  );
  runCase("一次性任务缺失", ctx, { "S7.oneshot": "fail" });
}

// 7. relogin
{
  const ctx = baseCtx();
  ctx.state.sessionExpiredAt = "2026-12-14T10:30:00";
  ctx.state.attempts.push({ at: "2026/12/14 10:30:00", mode: "sign", ok: false, error: "请重新登录" });
  runCase("登录过期", ctx, { "C1.relogin": "fail" });
}

// 8. 风控提示
{
  const ctx = baseCtx();
  ctx.state.attempts.push({ at: "2026/12/14 10:30:00", mode: "share", ok: false, error: "账号被限制，请稍后再试" });
  runCase("风控", ctx, { "C2.risk": "fail" });
}

// 9. 接口 status 非 ok + HTTP 错误
{
  const ctx = baseCtx();
  ctx.state.attempts.push({ at: "2026/12/14 10:30:00", mode: "sign", ok: false, error: "HTTP错误 status=503", apiStatus: "503", apiMsg: "服务不可用" });
  runCase("接口错误", ctx, { "A1.http": "fail", "A2.apiStatus": "fail" });
}

// 10. 版本落后
{
  const ctx = baseCtx();
  ctx.latestVersion = { status: "ok", latest: "1.4.0" };
  runCase("版本落后", ctx, { "A5.version": "info" });
}

// 11. 任务清单变了 + 签到任务消失
{
  const ctx = baseCtx();
  ctx.prev.snapshot.tasks = [
    { id: "sign", title: "签到", type: "sign", state: "已完成" },
    { id: "1", title: "分享任意帖子到社交平台", type: "share", state: "已完成" },
    { id: "19", title: "分享游戏详情到社交平台", type: "share", state: "已完成" },
  ];
  ctx.state.snapshot.tasks = [{ id: "1", title: "分享任意帖子到社交平台", type: "share", state: "已完成" }];
  runCase("清单变化", ctx, { "A3.taskList": "warn", "A4.signTask": "fail" });
}

// 11b. 官方新增脚本不处理的任务 -> 仅提示
{
  const ctx = baseCtx();
  ctx.state.snapshot.tasks = [
    ...ctx.state.snapshot.tasks,
    { id: "33", title: "发布一篇《空洞骑士：丝之歌》相关的内容", type: "todo", state: "waiting" },
  ];
  runCase("新增非脚本任务", ctx, { "A3.taskList": "info", "A4.signTask": "pass" });
}

// 11c. 基线里脚本处理的任务消失 -> 仍然警告
{
  const ctx = baseCtx();
  ctx.prev.snapshot.tasks = [
    ...ctx.prev.snapshot.tasks,
    { id: "19", title: "分享游戏详情到社交平台", type: "share", state: "finish" },
  ];
  ctx.state.snapshot.tasks = ctx.state.snapshot.tasks.filter((t) => t.id !== "19");
  runCase("脚本任务消失", ctx, { "A3.taskList": "warn" });
}

// 12. 币掉了 + 没给币 + 连签重置
{
  const ctx = baseCtx();
  ctx.prev.snapshot.coin = 40000;
  ctx.prev.snapshot.streak = 551;
  ctx.state.snapshot.coin = 20000; // 从 40000 掉一半，超过 1000 且超过 30%
  ctx.state.snapshot.streak = 1;
  ctx.state.anomaly = { mode: "sign", claimed: 100, delta: 0 };
  ctx.state.attempts.push({ at: "2026/12/14 10:39:23", mode: "sign", ok: true, claimed: 100, delta: 0, shortfall: true, missingAward: [] });
  runCase("数据异常", ctx, { "D2.coinDrop": "fail", "D3.streak": "warn", "D4.noCoin": "fail", "D5.shortfall": "warn" });
}

// 13. 失败重试过多
{
  const ctx = baseCtx();
  for (let i = 0; i < 6; i += 1) ctx.state.failures.push({ at: `2026/12/14 10:3${i}:00`, mode: "sign", class: "network", message: "网络错误" });
  runCase("重试过多", ctx, { "S11.retries": "fail" });
}

// 14. 残留锁 + 状态文件坏
{
  const ctx = baseCtx();
  fs.writeFileSync(ctx.lockFile, `999999|${ctx.now.getTime() - 3600000}`, "utf8");
  ctx.stateParse = { ok: false, error: "Unexpected token" };
  runCase("残留锁/坏状态", ctx, { "S10.lock": "warn", "E1.state": "fail" });
  fs.rmSync(ctx.lockFile, { force: true });
}

// 15. 体检自身太久没跑
{
  const ctx = baseCtx();
  // 时间要相对 ctx.now 算，不能跟真实时钟挂钩（否则第二天就变成“未来时间”导致断言失败）
  ctx.history = { runs: [{ at: new Date(ctx.now.getTime() - 6 * 3600 * 1000).toISOString(), verdict: "normal" }] };
  runCase("心跳过期", ctx, { "E6.heartbeat": "warn" });
}

// 16. D7：任务早就完成、本轮啥也没执行的 claimed=0 是正常的；真执行了却没解析到 +H币 才警告
{
  const ctx = baseCtx();
  ctx.state.attempts = [{ at: "2026/12/18 10:17:02", mode: "sign", ok: true, claimed: 0, delta: 0, executedCount: 0 }];
  runCase("没执行任务不算 D7", ctx, { "D7.awardParse": "pass" });
  ctx.state.attempts = [{ at: "2026/12/18 10:17:02", mode: "sign", ok: true, claimed: 0, delta: 0, executedCount: 1 }];
  runCase("执行了没解析到奖励文案", ctx, { "D7.awardParse": "warn" });
}

console.log(`结果：通过 ${passed}，失败 ${failed}`);
process.exitCode = failed ? 1 : 0;
