// 小黑盒每日打卡入口
// 流程：按阶段在随机时间触发 -> 先签到 -> 等 4~7 分钟随机间隔 -> 再做三个分享任务。
// 自己写 UTF-8 日志，避免 cmd/powershell 转码把中文写成乱码。
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { classifyError } = require("./health/collect");
const { resolveHeyboxCk } = require("./local-config");

const logDir = path.join(__dirname, "logs");
fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, "daily.log");
const stateFile = path.join(logDir, "state.json");
const lockFile = path.join(logDir, "run.lock");

// ---- 可调参数 -------------------------------------------------------------
// 四个阶段：09:00-12:00 / 13:00-16:00 / 16:00-19:00 / 19:00-22:00，每段内取随机时刻。
// 第一段负责当天的首次执行（签到+分享），后三段只是没跑成时的重试窗口。
const PHASES = {
  1: { startMin: 9 * 60, endMin: 12 * 60, label: "09:00-12:00" },
  2: { startMin: 13 * 60, endMin: 16 * 60, label: "13:00-16:00" },
  3: { startMin: 16 * 60, endMin: 19 * 60, label: "16:00-19:00" },
  4: { startMin: 19 * 60, endMin: 22 * 60, label: "19:00-22:00" },
};
// 窗口末尾留出的余量（分钟），避免随机到窗口最后一秒还在跑分享。
const WINDOW_TAIL_MARGIN_MIN = 12;
// 签到完成到分享任务之间的随机间隔：4~7 分钟。
const SHARE_DELAY_MIN_MS = Number(process.env.heybox_share_delay_min_ms || 4 * 60 * 1000);
const SHARE_DELAY_MAX_MS = Number(process.env.heybox_share_delay_max_ms || 7 * 60 * 1000);
// 锁的过期时间：超过这个时间认为上次异常退出，锁作废。
const LOCK_STALE_MS = 4 * 60 * 60 * 1000;
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const FORCE_NOW = argv.includes("--now");

function argValue(flag) {
  const hit = argv.find((item) => item.startsWith(`${flag}=`));
  return hit ? hit.slice(flag.length + 1) : null;
}

function write(line) {
  fs.appendFileSync(logFile, line + "\n", "utf8");
}

function stamp(date = new Date()) {
  return date.toLocaleString("zh-CN", { hour12: false });
}

function randomInt(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fmtClock(date) {
  return date.toLocaleTimeString("zh-CN", { hour12: false });
}

function dayKey(date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function loadState() {
  try {
    const data = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (data && typeof data === "object") return data;
  } catch {
    /* 第一次运行或文件损坏，当作没有状态 */
  }
  return {};
}

function saveState(state) {
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

// ---- 阶段与随机目标时间 ----------------------------------------------------
function inferPhase(date = new Date()) {
  const mins = date.getHours() * 60 + date.getMinutes();
  // 早于第一段开始（凌晨）也按第一段处理：目标会落在 09:00-12:00。
  if (mins < PHASES[1].endMin) return 1;
  if (mins < PHASES[2].endMin) return 2;
  if (mins < PHASES[3].endMin) return 3;
  if (mins < PHASES[4].endMin) return 4;
  return 4; // 22:00 以后手动跑也用第四段
}

function pickTarget(phase) {
  const { startMin, endMin, label } = PHASES[phase];
  const latest = Math.max(startMin, endMin - WINDOW_TAIL_MARGIN_MIN);
  const targetMin = randomInt(startMin, latest);
  const target = new Date();
  target.setHours(Math.floor(targetMin / 60), targetMin % 60, randomInt(0, 59), 0);
  return { target, label };
}

// ---- 锁：防止两个阶段的任务同时跑 -----------------------------------------
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM"; // 进程存在但当前用户没权限（正常不会发生）
  }
}

function acquireLock() {
  try {
    const raw = fs.readFileSync(lockFile, "utf8");
    const [pid, at] = raw.split("|");
    const age = Date.now() - Number(at);
    if (Number.isFinite(age) && age < LOCK_STALE_MS) {
      if (isPidAlive(Number(pid))) {
        return { ok: false, holder: `pid=${pid} at=${new Date(Number(at)).toLocaleString("zh-CN")}` };
      }
      write(`发现锁但持有进程 pid=${pid} 已经不在了（锁已 ${Math.round(age / 60000)} 分钟），接管`);
    } else {
      write(`发现过期锁（${raw}），接管`);
    }
  } catch {
    /* 没有锁文件 */
  }
  fs.writeFileSync(lockFile, `${process.pid}|${Date.now()}`, "utf8");
  return { ok: true };
}

function releaseLock() {
  try {
    const raw = fs.readFileSync(lockFile, "utf8");
    if (raw.startsWith(`${process.pid}|`)) fs.unlinkSync(lockFile);
  } catch {
    /* ignore */
  }
}

// 基线：按天保存快照，体检拿「今天 vs 最近一次成功」比对余额/连签/任务清单/版本。
function writeBaseline(today, snapshot) {
  const file = path.join(logDir, "baseline.json");
  let doc = { days: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed.days === "object") doc = { ...parsed, days: { ...parsed.days } };
  } catch {
    /* 第一次写基线 */
  }
  doc.days[today] = snapshot;
  doc.updatedAt = new Date().toISOString();
  const keep = Object.keys(doc.days).sort().slice(-30);
  doc.days = Object.fromEntries(keep.map((day) => [day, doc.days[day]]));
  try {
    fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  } catch (error) {
    write(`写基线失败: ${error.message}`);
  }
}

// ---- 子进程：分别跑「只签到」和「只分享」 ---------------------------------
function readResultFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// 把子进程结果折算成「奖励文案里声称的 H 币」和「实际 H 币变化」，用来抓「完成但没给币」。
function analyzeResult(result, mode = "") {
  const account = (result?.accounts || [])[0] || {};
  const tasks = account.tasks || [];
  let claimed = 0;
  const missingAward = [];
  for (const task of tasks) {
    // 本来就完成、本轮没实际执行的任务不参与奖励核对（重跑时余额自然不涨，避免误报）
    if (task.executed === false) continue;
    const hit = String(task.awardText || "").match(/(\d+)\s*H币/i);
    if (hit) claimed += Number(hit[1]);
    else if (task.state === "finish" && !task.awardText) missingAward.push(task.title || task.key);
  }
  const before = Number.isFinite(account.coinBefore) ? account.coinBefore : null;
  const after = Number.isFinite(account.coinAfter) ? account.coinAfter : null;
  const delta = before !== null && after !== null ? after - before : null;
  // 本轮真正执行过的任务数：用来区分「执行了但没解析到奖励文案」和「任务早就完成、本轮啥也没干」
  const executedCount = tasks.filter((task) => task.executed === true).length;
  // 签到文案里的「+100H币」是连签奖励描述，服务端不一定当场并入余额（2026-12-13 实测：
  // 签到声称 +100H币但余额 34255 纹丝不动，随后的分享却立刻 +100）。所以只对分享任务
  // 判「完成没给币」，签到只记提示，避免每天误报异常。
  const coinMissing = claimed > 0 && delta !== null && delta <= 0;
  const signTask = tasks.find((task) => task.isSign) || tasks.find((task) => /签到/.test(task.title || ""));
  const streakHit = String(signTask?.awardText || "").match(/连签\s*(\d+)\s*天/);
  const finished = tasks.filter((task) => task.state === "finish").length;
  return {
    claimed,
    executedCount,
    delta,
    coinBefore: before,
    coinAfter: after,
    missingAward,
    // 声称有 H 币奖励，但余额一分没涨 -> 典型的「完成但没给币」
    noCoin: mode !== "sign" && coinMissing,
    // 签到：文案声称有 H 币但余额没变，记提示不记异常
    signCoinNote: mode === "sign" && coinMissing,
    // 涨了但少于声称的数量 -> 记警告，不算异常
    shortfall: claimed > 0 && delta !== null && delta > 0 && delta < claimed,
    // 登录态过期（接口 status=relogin / 请重新登录）：不是任务失败，是凭证失效
    sessionExpired: Boolean(result?.sessionExpired) || (result?.accounts || []).some((a) => a && a.sessionExpired),
    // 给健康检查分类用的原始错误信息（heybox_sign 已把 errorCode/apiStatus/apiMsg 带出来）
    error: String(account.error || ""),
    errorCode: account.errorCode || null,
    apiStatus: account.apiStatus || null,
    apiMsg: account.apiMsg || null,
    // 当天快照：体检用「今天 vs 基线」比对余额/连签/任务清单/版本
    snapshot: account.ok
      ? {
          heyboxId: String(account.heyboxId || ""),
          nickname: account.nickname || "",
          coin: Number.isFinite(account.coinAfter) ? account.coinAfter : null,
          level: Number.isFinite(account.level) ? account.level : null,
          exp: Number.isFinite(account.exp) ? account.exp : null,
          streak: streakHit ? Number(streakHit[1]) : null,
          appVersion: account.version || "",
          build: account.build || "",
          tasks: tasks.map((task) => ({
            id: String(task.taskId || task.key || ""),
            title: task.title || "",
            type: task.isSign ? "sign" : task.state === "finish" ? "done" : "todo",
            state: task.state || "",
          })),
          completed: finished,
          total: tasks.length,
        }
      : null,
    ok: Boolean(result?.ok),
  };
}

function runScript(mode) {
  const started = Date.now();
  const resultFile = path.join(logDir, `result-${mode}.json`);
  try {
    fs.unlinkSync(resultFile);
  } catch {
    /* 没有旧文件 */
  }
  // 命令行/环境变量没给 heybox_ck 时，从 config.json / config.local.json 读取
  process.env.heybox_ck = resolveHeyboxCk();
  write(`--- 子进程 heybox_sign.js mode=${mode} 开始 ${stamp()} ---`);
  const result = spawnSync(process.execPath, [path.join(__dirname, "heybox_sign.js")], {
    cwd: __dirname,
    env: { ...process.env, HEYBOX_ONLY: mode, HEYBOX_RESULT_FILE: resultFile },
    encoding: "utf8",
    timeout: 15 * 60 * 1000,
    windowsHide: true,
  });
  if (result.stdout) write(result.stdout.trimEnd());
  if (result.stderr) write(`[stderr] ${result.stderr.trimEnd()}`);
  if (result.error) write(`[spawn error] ${result.error.message}`);
  const ok = result.status === 0;
  const detail = analyzeResult(readResultFile(resultFile), mode);
  if (detail.missingAward.length) {
    write(`[WARN] 任务已完成但响应里没有奖励文案: ${detail.missingAward.join(" | ")}`);
  }
  if (detail.claimed > 0 || detail.delta !== null) {
    write(
      `[奖励核对] mode=${mode} 声称H币=${detail.claimed} 余额变化=${detail.delta === null ? "未知" : detail.delta} (${detail.coinBefore} -> ${detail.coinAfter})`,
    );
  }
  if (detail.sessionExpired) {
    write(
      `[EXPIRED] 登录态已过期（接口返回 relogin / 请重新登录），本轮打不了卡。需要重新抓包登录更新 heybox_ck，步骤见 README.md「pkey 过期后怎么换」。`,
    );
  }
  if (!detail.ok && !detail.error) {
    const lines = String(result.stderr || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    detail.error = lines.slice(-3).join(" | ").slice(0, 500);
  }
  if (detail.noCoin) {
    write(
      `[ANOMALY] 完成但没给币：任务已完成、奖励文案声称 +${detail.claimed}H币，但余额从 ${detail.coinBefore} 变成 ${detail.coinAfter}（变化 ${detail.delta}）`,
    );
  } else if (detail.signCoinNote) {
    write(
      `[NOTE] 签到文案声称 +${detail.claimed}H币，但余额 ${detail.coinBefore} -> ${detail.coinAfter} 没变（签到奖励不一定当场入账，不计异常）`,
    );
  } else if (detail.shortfall) {
    write(`[WARN] 奖励少于声称：声称 +${detail.claimed}H币，实际 +${detail.delta}`);
  }
  write(`--- 子进程 mode=${mode} ${ok ? "成功" : `失败(exit=${result.status})`} 用时 ${((Date.now() - started) / 1000).toFixed(1)}s ---`);
  return { ok, status: result.status, detail };
}

// 把一次子进程运行的结果并进 state.json（给健康检查用）
function recordRun(state, mode, run, today, phase) {
  const errorText = String(run.detail.error || "");
  const errorClass = !run.ok && errorText ? classifyError(errorText).key : null;
  const entry = {
    phase,
    at: stamp(),
    ok: run.ok,
    exit: run.status,
    error: errorText.slice(0, 500),
    errorClass,
    errorCode: run.detail.errorCode,
    apiStatus: run.detail.apiStatus,
    apiMsg: run.detail.apiMsg,
    claimed: run.detail.claimed,
    executedCount: run.detail.executedCount,
    delta: run.detail.delta,
    coinBefore: run.detail.coinBefore,
    coinAfter: run.detail.coinAfter,
    missingAward: run.detail.missingAward,
    noCoin: run.detail.noCoin,
    signCoinNote: run.detail.signCoinNote,
    shortfall: run.detail.shortfall,
    sessionExpired: run.detail.sessionExpired,
  };
  // 只有「同一天」的状态才能继承。跨天时磁盘上还留着昨天的 signOk/shareOk，
  // 直接 spread 会把昨天的 shareOk=true 带进今天，导致分享任务被误判为已完成而跳过。
  const base = state && state.date === today ? state : { date: today };
  const next = { ...base, date: today };
  next[mode] = entry;
  next[`${mode}Ok`] = run.ok;
  next[`${mode}At`] = entry.at;
  next.attempts = [...(base.attempts || []), { mode, ...entry }].slice(-20);
  if (!run.ok) {
    next.failures = [
      ...(Array.isArray(base.failures) ? base.failures : []),
      { at: entry.at, mode, class: errorClass || "unknown", message: errorText.slice(0, 300) },
    ].slice(-20);
  }
  if (run.detail.snapshot) {
    next.snapshot = run.detail.snapshot;
    writeBaseline(today, run.detail.snapshot);
  }
  next.warnings = Array.isArray(base.warnings) ? base.warnings.slice() : [];
  if (entry.missingAward.length) {
    next.warnings.push(`${mode}: 任务完成但没有奖励文案 ${entry.missingAward.join(" | ")}`);
  }
  if (entry.shortfall) {
    next.warnings.push(`${mode}: 奖励少于声称（${entry.claimed} -> ${entry.delta}）`);
  }
  if (entry.noCoin) {
    next.anomaly = { type: "no_coin", mode, at: entry.at, claimed: entry.claimed, delta: entry.delta };
    next.warnings.push(`${mode}: 完成但没给币（声称 +${entry.claimed}H币，实际 ${entry.delta}）`);
  } else if (mode === "sign" && run.ok) {
    // 签到成功且这次没有「没给币」问题，清掉过期异常标记
    delete next.anomaly;
  }
  if (run.detail.sessionExpired) {
    next.sessionExpiredAt = entry.at;
    next.sessionExpiredMode = mode;
    next.warnings.push(`${mode}: 登录态过期（relogin），需要重新抓包更新 heybox_ck`);
  } else if (run.ok) {
    // 有任意一轮成功，说明凭证明明是好的，清掉旧的过期标记
    delete next.sessionExpiredAt;
    delete next.sessionExpiredMode;
  }
  next.warnings = next.warnings.slice(-20);
  return next;
}

// ---- 每日规划：算好随机时刻，交给系统定时器，不再让进程自己睡几个小时 -------
function computePlan(now = new Date()) {
  const { startMin, endMin } = PHASES[1];
  const latest = Math.max(startMin, endMin - WINDOW_TAIL_MARGIN_MIN);
  const targetMin = randomInt(startMin, latest);
  const signAt = new Date(now);
  signAt.setHours(Math.floor(targetMin / 60), targetMin % 60, randomInt(0, 59), 0);
  // 规划跑晚了（比如 11:50 才开机）：把签到放到 1~3 分钟后，别落在过去。
  if (signAt.getTime() < now.getTime() + 90 * 1000) {
    signAt.setTime(now.getTime() + randomInt(60, 180) * 1000);
  }
  const shareAt = new Date(signAt.getTime() + randomInt(SHARE_DELAY_MIN_MS, SHARE_DELAY_MAX_MS));
  return { signAt, shareAt };
}

function isoLocal(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function registerTasks(day, signAt, shareAt) {
  const script = path.join(__dirname, "plan_day.ps1");
  const res = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
      "-Day",
      day,
      "-SignIso",
      isoLocal(signAt),
      "-ShareIso",
      isoLocal(shareAt),
    ],
    { encoding: "utf8", windowsHide: true }
  );
  const out = `${res.stdout || ""}${res.stderr || ""}`.trim();
  return { ok: res.status === 0, out };
}

async function planDay(state, today) {
  const dry = argv.includes("--dry");
  if (state.signOk && state.shareOk && !dry) {
    write("今天已经完成，不需要再规划");
    return 0;
  }
  const planned = state.planned && state.planned.date === today ? state.planned : null;
  if (planned && !argv.includes("--force") && !dry) {
    write(`今日已规划：签到 ${planned.signAt}，分享 ${planned.shareAt}（要重排加 --force）`);
    return 0;
  }
  const { signAt, shareAt } = computePlan(new Date());
  if (dry) {
    const line = `[规划] 签到 ${fmtClock(signAt)} 分享 ${fmtClock(shareAt)}（--dry 只看不写）`;
    write(line);
    console.log(line);
    return 0;
  }
  const next = { ...(state.date === today ? state : { date: today }), date: today };
  next.planned = { date: today, signAt: isoLocal(signAt), shareAt: isoLocal(shareAt) };
  saveState(next);
  write(`规划：签到 ${fmtClock(signAt)}，分享 ${fmtClock(shareAt)}`);
  const r = registerTasks(today, signAt, shareAt);
  write(r.ok ? `已注册一次性任务：HeyboxSign-${today.replaceAll("-", "")} / HeyboxShare-${today.replaceAll("-", "")}` : `注册任务失败：${r.out}`);
  if (!r.ok) console.log(r.out);
  return r.ok ? 0 : 1;
}

// ---- 主流程 ---------------------------------------------------------------
async function main() {
  write(`===== ${stamp()} =====`);
  const now = new Date();
  const today = dayKey(now);
  const legacyPhase = Number(argValue("--phase")) || 0;

  let state = loadState();
  if (state.date !== today) state = { date: today };

  let mode = (argValue("--mode") || "").toLowerCase();
  if (!mode) mode = legacyPhase ? (state.signOk ? "share" : "sign") : "catchup";
  write(`模式=${mode} 今日=${today} 签到=${state.signOk ? "已完成" : "未完成"} 分享=${state.shareOk ? "已完成" : "未完成"}`);

  if (mode === "plan") return planDay(state, today);

  if (state.signOk && state.shareOk) {
    write("今天已经完成，跳过");
    return 0;
  }

  const lock = acquireLock();
  if (!lock.ok) {
    write(`已有实例在跑（${lock.holder}），本次跳过`);
    return 0;
  }

  try {
    if (mode === "sign" || mode === "catchup") {
      if (!state.signOk) {
        const sign = runScript("sign");
        state = recordRun(loadState(), "sign", sign, today, legacyPhase);
        saveState(state);
        if (!sign.ok) {
          write("签到未成功，等下一次重试");
          return 1;
        }
        write("签到成功");
      } else {
        write("签到此前已完成，跳过签到");
      }
    }

    if (mode === "share" || mode === "catchup") {
      state = loadState();
      if (!state.shareOk) {
        if (mode === "catchup") {
          const delay = randomInt(SHARE_DELAY_MIN_MS, SHARE_DELAY_MAX_MS);
          write(`等 ${(delay / 60000).toFixed(1)} 分钟后做分享（${fmtClock(new Date(Date.now() + delay))}）`);
          await sleep(delay);
        }
        const share = runScript("share");
        state = recordRun(loadState(), "share", share, today, legacyPhase);
        saveState(state);
        if (!share.ok) {
          write("分享任务未全部完成，等下一次重试");
          return 1;
        }
        write("分享任务完成");
      } else {
        write("分享此前已完成，跳过分享");
      }
    }

    write(`今日全部完成 ${stamp()}`);
    return 0;
  } finally {
    releaseLock();
  }
}

module.exports = { analyzeResult, recordRun };

if (require.main === module) {
  main()
    .then((code) => {
      write(`exit=${code}`);
      process.exitCode = code;
    })
    .catch((error) => {
      write(`异常: ${error && error.stack ? error.stack : error}`);
      write("exit=1");
      process.exitCode = 1;
    });
}
