#!/usr/bin/env node
// 小黑盒每日任务 · 体检
//
// 用法：
//   node check_daily_health.js            # 文本报告，退出码 0=正常/待跑 1=异常 2=体检自身出错
//   node check_daily_health.js --json     # 机器可读（version 2，含逐项 checks）
//   node check_daily_health.js --quiet    # 不输出，只看退出码
//   node check_daily_health.js --no-probe # 跳过官方版本探测（离线/被墙时）
//
// verdict：
//   normal   今天签到+分享都完成，且没有任何 warn/fail
//   pending  还没到 22:10，今天仍在正常窗口内
//   abnormal 有 fail/warn，或过了 22:10 还没跑完
//   error    体检脚本自己没跑起来（state 都读不到那种极端情况由 checks 报 E1）
//
// 任何 warn 也算 abnormal（用户要求“两级：异常就推”），pending 不推。
const fs = require("fs");
const { FILES, TASKS, THRESHOLDS } = require("./health/config");
const {
  readJson,
  readTodayLog,
  queryTasks,
  collectEnv,
  probeLatestVersion,
  readBaseline,
  previousSnapshot,
  readHistory,
  parseLocalTime,
  hmToDate,
} = require("./health/collect");
const { buildChecks, GROUPS } = require("./health/checks");

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const quiet = argv.includes("--quiet");
const noProbe = argv.includes("--no-probe");
// 只给自测用：把“现在”钉到某个时刻，方便复现 pending / 过截止两种结论
const nowArg = argv.find((arg) => arg.startsWith("--now="));

const ICON = { pass: "✓", warn: "!", fail: "✗", skip: "-", info: "i" };
const LABEL = { pass: "PASS", warn: "WARN", fail: "FAIL", skip: "SKIP", info: "INFO" };

function dayKey(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function fmtTime(value) {
  const d = parseLocalTime(value);
  return d ? d.toLocaleString("zh-CN", { hour12: false }) : value || "未知";
}

// 今天的 H 币余额：优先用快照；旧版 state（没 snapshot/lastCoin）从签到/分享记录里取。
function pickTodayCoin(state) {
  if (Number.isFinite(state.snapshot?.coin)) return state.snapshot.coin;
  if (Number.isFinite(state.lastCoin)) return state.lastCoin;
  for (const entry of [state.share, state.sign]) {
    if (Number.isFinite(entry?.coinAfter)) return entry.coinAfter;
  }
  for (const entry of [state.share, state.sign]) {
    if (Number.isFinite(entry?.coinBefore)) return entry.coinBefore;
  }
  return null;
}

async function main() {
  const now = nowArg ? new Date(nowArg.slice("--now=".length)) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error(`--now 不是合法时间：${nowArg}`);
  const today = dayKey(now);
  const hm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  const stateParse = readJson(FILES.state);
  const state = stateParse.ok && stateParse.value && typeof stateParse.value === "object" ? stateParse.value : {};
  const fresh = state.date === today;
  const planned = fresh && state.planned && state.planned.date === today ? state.planned : null;
  // 当天一次性任务（签到/分享）名字是动态的，体检要单独把它们加进查询名单，
  // 否则 S7 永远查不到（2026-12-15 09:00 的误报就是这么来的）。
  const dayCompact = today.replace(/-/g, "");
  const oneShotNames = planned ? [`HeyboxSign-${dayCompact}`, `HeyboxShare-${dayCompact}`] : [];
  const tasks = queryTasks(oneShotNames);
  const env = collectEnv(now);
  const latestVersion = noProbe ? { status: "skip", reason: "按参数跳过探测" } : await probeLatestVersion();
  const baseline = readBaseline();
  const prev = previousSnapshot(baseline, today);
  const log = readTodayLog(today);
  const history = readHistory();

  const todayCoin = fresh ? pickTodayCoin(state) : null;
  const ctx = { now, today, hm, state, stateParse, fresh, planned, tasks, env, baseline, prev, latestVersion, log, history, coin: todayCoin };
  const checks = buildChecks(ctx);

  const fails = checks.filter((c) => c.status === "fail");
  const warns = checks.filter((c) => c.status === "warn");
  const done = Boolean(state.signOk && state.shareOk);
  const pastDeadline = now.getTime() > hmToDate(THRESHOLDS.deadline, now).getTime();

  let verdict;
  if (!stateParse.ok) verdict = "abnormal";
  else if (fails.length || warns.length) verdict = "abnormal";
  else if (!done && !pastDeadline) verdict = "pending";
  else if (!done) verdict = "abnormal";
  else verdict = "normal";

  const reasons = [...fails, ...warns].map((c) => `${c.title}：${c.detail}`);
  const sessionExpired = Boolean(state.sessionExpiredAt) || fails.some((c) => c.id === "C1.relogin");

  // 体检历史（用于“上次体检多久前”和 verdict 变化）
  const lastRun = history.runs.slice(-1)[0] || null;
  const changed = lastRun && lastRun.verdict !== verdict ? { from: lastRun.verdict, to: verdict } : null;
  try {
    const runs = [...history.runs, { at: now.toISOString(), verdict, fail: fails.length, warn: warns.length }].slice(-500);
    fs.writeFileSync(FILES.history, `${JSON.stringify({ runs }, null, 2)}\n`, "utf8");
  } catch {
    /* 历史写不了不影响体检结论 */
  }

  const report = {
    schemaVersion: 2,
    checkedAt: now.toISOString(),
    checkedAtLocal: fmtTime(now.toISOString()),
    verdict,
    ok: verdict === "normal" || verdict === "pending",
    state: verdict === "normal" ? "normal" : verdict === "pending" ? "pending" : "abnormal",
    reasons,
    summary: fails.length
      ? `${fails.length} 项异常`
      : warns.length
        ? `${warns.length} 项警告`
        : done
          ? "今天全部完成"
          : `今天还没跑完（截止 ${THRESHOLDS.deadline}）`,
    changed,
    counts: {
      pass: checks.filter((c) => c.status === "pass").length,
      warn: warns.length,
      fail: fails.length,
      skip: checks.filter((c) => c.status === "skip").length,
      info: checks.filter((c) => c.status === "info").length,
    },
    checks,
    sessionExpired,
    tasks: (tasks.list || [])
      .filter((task) => TASKS.some((spec) => spec.name === task.name))
      .map((task) => ({
      name: task.name,
      exists: Boolean(task.exists),
      enabled: Boolean(task.enabled),
      state: task.state,
      nextRunLocal: task.nextRun,
      lastRun: task.lastRun,
      lastResult: task.lastResult,
      action: task.action,
      })),
    // 当天一次性任务的查询结果（不放进 tasks，避免外部自检把它当成「常驻任务缺下次运行时间」）
    oneShotTasks: (tasks.list || [])
      .filter((task) => !TASKS.some((spec) => spec.name === task.name))
      .map((task) => ({
        name: task.name,
        exists: Boolean(task.exists),
        state: task.state,
        nextRunLocal: task.nextRun,
        lastRun: task.lastRun,
        lastResult: task.lastResult,
      })),
    today: {
      stateDate: state.date || null,
      signOk: Boolean(state.signOk),
      shareOk: Boolean(state.shareOk),
      planned: planned ? { signAt: planned.signAt, shareAt: planned.shareAt } : null,
      snapshot: state.snapshot || null,
      anomaly: state.anomaly || null,
      warnings: Array.isArray(state.warnings) ? state.warnings : [],
      attempts: Array.isArray(state.attempts) ? state.attempts.length : 0,
      failures: Array.isArray(state.failures) ? state.failures : [],
      sessionExpiredAt: state.sessionExpiredAt || null,
      lastCoin: todayCoin,
    },
    baseline: {
      prevDate: prev?.date || null,
      prev: prev?.snapshot || null,
      current: state.snapshot || null,
    },
    environment: {
      node: env.node,
      nodeMajor: env.nodeMajor,
      timeZone: env.timeZone,
      offsetMin: env.offsetMin,
      diskFreeGB: env.diskFreeGB,
      logWritable: env.logWritable,
    },
    appVersion: latestVersion,
    log: { found: log.found, lines: log.lines.length },
  };

  if (!quiet) {
    if (asJson) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      printText(report);
    }
  }
  process.exitCode = verdict === "abnormal" ? 1 : 0;
}

function printText(report) {
  const lines = [];
  const head = { normal: "正常", pending: "待跑（未到截止时间）", abnormal: "异常" }[report.verdict] || report.verdict;
  lines.push(`小黑盒每日任务体检 · ${fmtTime(report.checkedAt)} · ${head}`);
  lines.push(`结论：${report.summary}`);
  if (report.changed) lines.push(`状态变化：${report.changed.from} -> ${report.changed.to}`);
  lines.push("");
  let lastGroup = "";
  for (const check of report.checks) {
    if (check.group !== lastGroup) {
      lines.push(`[${GROUPS[check.group] || check.group}]`);
      lastGroup = check.group;
    }
    lines.push(`  ${ICON[check.status]} ${check.title}${check.detail ? ` — ${check.detail}` : ""}`);
  }
  lines.push("");
  lines.push(
    `统计：通过 ${report.counts.pass} · 警告 ${report.counts.warn} · 异常 ${report.counts.fail} · 跳过 ${report.counts.skip} · 提示 ${report.counts.info}｜` +
      `签到 ${report.today.signOk ? "✓" : "✗"} 分享 ${report.today.shareOk ? "✓" : "✗"}｜H币 ${report.today.lastCoin ?? "?"}`
  );
  if (report.reasons.length) {
    lines.push("");
    lines.push("需要处理：");
    report.reasons.forEach((item, index) => lines.push(`  ${index + 1}. ${item}`));
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

main().catch((error) => {
  const msg = `体检脚本自身出错：${error && error.stack ? error.stack : error}`;
  if (!quiet) console.log(asJson ? JSON.stringify({ schemaVersion: 2, verdict: "error", error: msg }) : msg);
  process.exitCode = 2;
});
