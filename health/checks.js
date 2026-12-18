// 体检规则表：每项返回 { id, group, title, status, detail }。
// status: pass | warn | fail | skip | info。verdict 由 check_daily_health.js 汇总：
// 任何 fail 或 warn -> abnormal；都通过但当天还没跑完 -> pending；否则 normal。
const fs = require("fs");
const { THRESHOLDS, TASKS, KEYWORDS } = require("./config");
const { FILES, classifyError, compareVersion, parseLocalTime, hmToDate } = require("./collect");

const GROUPS = {
  schedule: "调度",
  credential: "凭证",
  api: "接口",
  data: "数据",
  env: "环境",
};

function makeCheck(id, group, title, status, detail) {
  return { id, group, title, status, detail: detail || "" };
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function dayDiff(from, to) {
  const a = parseLocalTime(from);
  const b = parseLocalTime(to);
  if (!a || !b) return null;
  return Math.round((b.setHours(0, 0, 0, 0) - a.setHours(0, 0, 0, 0)) / 86400000);
}

function errorTexts(ctx) {
  const out = [];
  for (const attempt of asArray(ctx.state.attempts)) {
    if (!attempt.ok && attempt.error) out.push({ source: attempt.mode || "attempt", at: attempt.at, text: attempt.error });
  }
  for (const failure of asArray(ctx.state.failures)) {
    out.push({ source: failure.mode || "failure", at: failure.at, text: failure.message || "" });
  }
  for (const line of asArray(ctx.log.lines)) {
    if (/(失败|错误|异常|\[EXPIRED\]|\[ANOMALY\]|\[WARN\])/.test(line)) out.push({ source: "log", at: "", text: line.trim() });
  }
  return out;
}

function matchKeywords(texts, key) {
  const words = KEYWORDS[key] || [];
  const hits = [];
  for (const item of texts) {
    for (const word of words) {
      if (item.text && item.text.toLowerCase().includes(String(word).toLowerCase())) {
        hits.push({ word, text: item.text.slice(0, 160) });
        break;
      }
    }
  }
  return hits;
}

function scheduleChecks(ctx) {
  const checks = [];
  const tasks = ctx.tasks.list || [];
  const byName = Object.fromEntries(tasks.map((task) => [task.name, task]));

  const missing = TASKS.filter((spec) => !byName[spec.name] || !byName[spec.name].exists);
  const disabled = TASKS.filter((spec) => byName[spec.name] && byName[spec.name].exists && (!byName[spec.name].enabled || /Disabled|禁用/i.test(byName[spec.name].state || "")));
  checks.push(
    makeCheck(
      "S1.tasks",
      "schedule",
      "四个常驻计划任务存在且启用",
      !ctx.tasks.ok ? "fail" : missing.length || disabled.length ? "fail" : "pass",
      !ctx.tasks.ok
        ? `查询计划任务失败：${ctx.tasks.error}`
        : missing.length || disabled.length
          ? `缺失：${missing.map((s) => s.name).join("、") || "无"}；禁用：${disabled.map((s) => s.name).join("、") || "无"}`
          : "HeyboxPlan / HeyboxCatchup-1/2/3 都在"
    )
  );

  const badAction = TASKS.filter((spec) => byName[spec.name] && byName[spec.name].exists && !String(byName[spec.name].action || "").includes(spec.mode));
  checks.push(
    makeCheck(
      "S2.action",
      "schedule",
      "任务动作参数与模式匹配",
      !ctx.tasks.ok ? "skip" : badAction.length ? "fail" : "pass",
      badAction.length
        ? badAction.map((spec) => `${spec.name} 应含 ${spec.mode}，实际「${byName[spec.name].action}」`).join("；")
        : "每个任务都带对应的 --mode"
    )
  );

  const noNext = TASKS.filter((spec) => {
    const task = byName[spec.name];
    if (!task || !task.exists) return false;
    const next = parseLocalTime(task.nextRun);
    return !next;
  });
  checks.push(
    makeCheck(
      "S3.nextrun",
      "schedule",
      "常驻任务有下次运行时间",
      !ctx.tasks.ok ? "skip" : noNext.length ? "fail" : "pass",
      noNext.length ? noNext.map((spec) => `${spec.name} 没有 NextRunTime`).join("；") : "都能算出下一次运行时间"
    )
  );

  const planned = ctx.planned;
  const done = Boolean(ctx.state.signOk && ctx.state.shareOk);
  const nowHM = ctx.hm;
  if (!planned && !done && nowHM >= THRESHOLDS.planBy) {
    checks.push(makeCheck("S4.plan", "schedule", "今天有随机规划记录", "fail", `已过 ${THRESHOLDS.planBy} 仍没有 state.planned，HeyboxPlan 可能没跑`));
  } else {
    checks.push(makeCheck("S4.plan", "schedule", "今天有随机规划记录", "pass", planned ? `签到 ${planned.signAt}，分享 ${planned.shareAt}` : done ? "今天已完成，无需规划" : "未到规划检查点"));
  }

  const signAt = planned ? parseLocalTime(planned.signAt) : null;
  const signOverdue = Boolean(signAt && !ctx.state.signOk && ctx.now.getTime() > signAt.getTime() + THRESHOLDS.overdueGraceMin * 60000);
  checks.push(
    makeCheck(
      "S5.signOverdue",
      "schedule",
      "签到任务按时执行",
      signOverdue ? "fail" : planned || done ? "pass" : "skip",
      signOverdue
        ? `计划 ${planned.signAt}，已过 ${THRESHOLDS.overdueGraceMin} 分钟仍未签到`
        : ctx.state.signOk
          ? "已签到"
          : planned
            ? `计划 ${planned.signAt}，还没到点`
            : "无规划"
    )
  );

  const shareAt = planned ? parseLocalTime(planned.shareAt) : null;
  const shareOverdue = Boolean(shareAt && !ctx.state.shareOk && ctx.now.getTime() > shareAt.getTime() + THRESHOLDS.overdueGraceMin * 60000);
  checks.push(
    makeCheck(
      "S6.shareOverdue",
      "schedule",
      "分享任务按时执行",
      shareOverdue ? "fail" : planned || done ? "pass" : "skip",
      shareOverdue
        ? `计划 ${planned.shareAt}，已过 ${THRESHOLDS.overdueGraceMin} 分钟仍未分享`
        : ctx.state.shareOk
          ? "已完成分享"
          : planned
            ? `计划 ${planned.shareAt}，还没到点`
            : "无规划"
    )
  );

  const day = ctx.today.replace(/-/g, "");
  const oneShots = [
    { mode: "sign", name: `HeyboxSign-${day}`, ok: ctx.state.signOk },
    { mode: "share", name: `HeyboxShare-${day}`, ok: ctx.state.shareOk },
  ].filter((item) => planned && !item.ok);
  const oneShotBad = [];
  for (const item of oneShots) {
    const task = byName[item.name];
    if (!task || !task.exists) {
      oneShotBad.push(`${item.name} 不存在`);
      continue;
    }
    const result = Number(task.lastResult);
    if (Number.isFinite(result) && ![0, 267009, 267011].includes(result)) oneShotBad.push(`${item.name} 上次结果 0x${result.toString(16)}`);
  }
  checks.push(
    makeCheck(
      "S7.oneshot",
      "schedule",
      "当天一次性任务已注册且没报错",
      oneShotBad.length ? "fail" : oneShots.length ? "pass" : "skip",
      oneShotBad.length ? oneShotBad.join("；") : oneShots.length ? oneShots.map((i) => i.name).join("、") : "今天不需要一次性任务"
    )
  );

  const deadline = hmToDate(THRESHOLDS.deadline, ctx.now);
  const pastDeadline = ctx.now.getTime() > deadline.getTime();
  checks.push(
    makeCheck(
      "S8.deadline",
      "schedule",
      "今天在截止时间前跑完",
      pastDeadline && !done ? "fail" : "pass",
      done ? "签到+分享都完成" : pastDeadline ? `已过 ${THRESHOLDS.deadline} 仍未完成` : `截止 ${THRESHOLDS.deadline}，还没到`
    )
  );

  const diff = ctx.fresh ? 0 : dayDiff(ctx.state.date, ctx.today);
  checks.push(
    makeCheck(
      "S9.staleState",
      "schedule",
      "状态文件没有跨天残留",
      diff !== null && diff >= 2 ? "fail" : "pass",
      diff !== null && diff >= 2 ? `state.date=${ctx.state.date}，比今天早 ${diff} 天，脚本可能连续多天没跑` : ctx.fresh ? "state 是今天的" : "state 是昨天的，新一天还没开始跑"
    )
  );

  let lock = null;
  try {
    const raw = fs.readFileSync(ctx.lockFile || FILES.lock, "utf8").trim();
    const [pid, at] = raw.split("|");
    lock = { pid: Number(pid), at: Number(at), ageMin: Math.round((Date.now() - Number(at)) / 60000) };
  } catch {
    /* 没有锁 */
  }
  let lockStatus = "pass";
  let lockDetail = "没有锁文件";
  if (lock) {
    let alive = false;
    try {
      process.kill(lock.pid, 0);
      alive = true;
    } catch {
      alive = false;
    }
    if (!alive) {
      lockStatus = "warn";
      lockDetail = `残留锁 pid=${lock.pid}（${lock.ageMin} 分钟前），进程已退出，下次运行会自动接管`;
    } else if (lock.ageMin > THRESHOLDS.staleLockMin) {
      lockStatus = "warn";
      lockDetail = `锁已 ${lock.ageMin} 分钟，进程 pid=${lock.pid} 仍在，可能卡住`;
    } else {
      lockDetail = `运行中 pid=${lock.pid}（${lock.ageMin} 分钟）`;
    }
  }
  checks.push(makeCheck("S10.lock", "schedule", "互斥锁状态正常", lockStatus, lockDetail));

  const failures = asArray(ctx.state.failures);
  checks.push(
    makeCheck(
      "S11.retries",
      "schedule",
      "当天失败重试次数在阈值内",
      failures.length >= THRESHOLDS.retriesWarn * 2 ? "fail" : failures.length >= THRESHOLDS.retriesWarn ? "warn" : "pass",
      failures.length ? `${failures.length} 次失败：${failures.slice(-3).map((f) => `${f.mode}/${f.class}`).join("、")}` : "没有失败记录"
    )
  );

  const successByMode = {};
  for (const attempt of asArray(ctx.state.attempts)) {
    if (attempt.ok) successByMode[attempt.mode] = (successByMode[attempt.mode] || 0) + 1;
  }
  const repeats = Object.entries(successByMode).filter(([, count]) => count >= THRESHOLDS.repeatWarn);
  checks.push(
    makeCheck(
      "S12.repeat",
      "schedule",
      "没有重复执行同一步",
      repeats.length ? "warn" : "pass",
      repeats.length ? repeats.map(([mode, count]) => `${mode} 成功执行 ${count} 次`).join("；") : "每个模式最多成功一次"
    )
  );

  return checks;
}

function credentialChecks(ctx) {
  const checks = [];
  const texts = errorTexts(ctx);
  const reloginHits = [
    ...(ctx.state.sessionExpired ? [{ text: `sessionExpiredAt=${ctx.state.sessionExpiredAt}` }] : []),
    ...texts.filter((item) => /relogin|重新登录|登录已失效|登录态/.test(item.text)),
  ];
  checks.push(
    makeCheck(
      "C1.relogin",
      "credential",
      "登录态有效（未触发 relogin）",
      reloginHits.length ? "fail" : "pass",
      reloginHits.length ? `命中 ${reloginHits.length} 处：${reloginHits[0].text.slice(0, 160)}` : "没有登录态过期迹象"
    )
  );

  const riskHits = matchKeywords(texts, "risk");
  checks.push(
    makeCheck(
      "C2.risk",
      "credential",
      "没有风控/封禁提示",
      riskHits.length ? "fail" : "pass",
      riskHits.length ? `命中「${riskHits[0].word}」：${riskHits[0].text}` : "没有封禁/限制/频繁类提示"
    )
  );

  const prevId = ctx.prev?.snapshot?.heyboxId;
  const curId = ctx.state.snapshot?.heyboxId;
  checks.push(
    makeCheck(
      "C3.identity",
      "credential",
      "登录账号与基线一致",
      prevId && curId && String(prevId) !== String(curId) ? "fail" : "pass",
      prevId && curId ? (String(prevId) === String(curId) ? `heybox_id=${curId}` : `基线 ${prevId} -> 现在 ${curId}`) : "缺基线或今天还没跑，跳过比对"
    )
  );

  return checks;
}

function apiChecks(ctx) {
  const checks = [];
  const texts = errorTexts(ctx);

  const httpHits = texts.filter((item) => /HTTP错误|statusCode|502|503|504/.test(item.text));
  checks.push(
    makeCheck("A1.http", "api", "接口没有 HTTP 层错误", httpHits.length ? "fail" : "pass", httpHits.length ? httpHits[0].text.slice(0, 180) : "没有 HTTP 非 2xx / 5xx 记录")
  );

  const badApi = asArray(ctx.state.attempts).filter((a) => a.apiStatus && String(a.apiStatus) !== "ok" && !a.sessionExpired);
  checks.push(
    makeCheck(
      "A2.apiStatus",
      "api",
      "接口业务状态正常",
      badApi.length ? "fail" : "pass",
      badApi.length ? `status=${badApi[0].apiStatus} msg=${badApi[0].apiMsg || ""}` : "没有 status≠ok 的响应"
    )
  );

  const prevTasks = ctx.prev?.snapshot?.tasks;
  const curTasks = ctx.state.snapshot?.tasks;
  if (Array.isArray(prevTasks) && Array.isArray(curTasks)) {
    const prevSet = new Map(prevTasks.map((t) => [String(t.id || t.title), t.title]));
    const curSet = new Map(curTasks.map((t) => [String(t.id || t.title), t.title]));
    const removed = [...prevSet.keys()].filter((k) => !curSet.has(k));
    const added = [...curSet.keys()].filter((k) => !prevSet.has(k));
    const taskKey = (t) => String(t.id || t.title);
    const SHARE_TASK_IDS = new Set(["1", "19", "31"]);
    const isHandled = (key) => {
      if (SHARE_TASK_IDS.has(key)) return true;
      const task = curTasks.find((t) => taskKey(t) === key) || prevTasks.find((t) => taskKey(t) === key);
      return task?.type === "sign";
    };
    const addedHandled = added.filter(isHandled);
    const addedIgnored = added.filter((key) => !isHandled(key));
    const hasRealChange = removed.length > 0 || addedHandled.length > 0;
    const taskStatus = hasRealChange ? "warn" : addedIgnored.length ? "info" : "pass";
    let taskDetail = `${curTasks.length} 个任务与基线相同`;
    if (hasRealChange) {
      taskDetail =
        `移除：${removed.map((k) => prevSet.get(k)).join("、") || "无"}；新增：${added.map((k) => curSet.get(k)).join("、") || "无"}`;
    } else if (addedIgnored.length) {
      taskDetail = `新增脚本不处理的官方任务（仅提示，不影响打卡）：${addedIgnored.map((k) => curSet.get(k)).join("、")}`;
    }
    checks.push(
      makeCheck(
        "A3.taskList",
        "api",
        "每日任务清单与基线一致",
        taskStatus,
        taskDetail
      )
    );
    const hadSign = prevTasks.some((t) => t.type === "sign");
    const hasSign = curTasks.some((t) => t.type === "sign");
    checks.push(
      makeCheck("A4.signTask", "api", "签到任务仍存在", hadSign && !hasSign ? "fail" : "pass", hasSign ? "任务列表里有签到任务" : hadSign ? "基线有签到任务、今天没了" : "基线里没有签到任务，跳过")
    );
  } else {
    checks.push(makeCheck("A3.taskList", "api", "每日任务清单与基线一致", "skip", "缺基线或今天还没跑"));
    checks.push(makeCheck("A4.signTask", "api", "签到任务仍存在", "skip", "缺基线或今天还没跑"));
  }

  const curVersion = ctx.state.snapshot?.appVersion;
  if (ctx.latestVersion.status === "ok" && curVersion) {
    const cmp = compareVersion(ctx.latestVersion.latest, curVersion);
    checks.push(
      makeCheck(
        "A5.version",
        "api",
        "小黑盒版本没有落后商店太多",
        cmp > 0 ? "info" : "pass",
        cmp > 0
          ? `当前 ${curVersion}，商店最新 ${ctx.latestVersion.latest}（商店先发/分流，脚本实际用服务端 boot 下发的版本号，仅提示）`
          : `当前 ${curVersion}，商店 ${ctx.latestVersion.latest}`
      )
    );
  } else {
    checks.push(
      makeCheck("A5.version", "api", "小黑盒版本没有落后商店太多", "skip", ctx.latestVersion.status === "ok" ? "今天还没拿到版本号" : `版本探测跳过：${ctx.latestVersion.reason || "未知"}`)
    );
  }

  const networkHits = texts.filter((item) => classifyError(item.text).key === "network");
  const done = Boolean(ctx.state.signOk && ctx.state.shareOk);
  checks.push(
    makeCheck(
      "A6.network",
      "api",
      "没有导致失败的持续网络错误",
      networkHits.length ? (done ? "warn" : "fail") : "pass",
      networkHits.length ? `${networkHits.length} 处网络错误，最后一条：${networkHits[0].text.slice(0, 160)}` : "没有网络类错误"
    )
  );

  return checks;
}

function dataChecks(ctx) {
  const checks = [];
  const snap = ctx.state.snapshot || {};
  // 旧版 state 没有 snapshot，余额从 sign/share 记录里取（check_daily_health 已算进 ctx.coin）
  const coin = Number.isFinite(snap.coin) ? snap.coin : ctx.coin;
  const prev = ctx.prev?.snapshot || null;
  const attempts = asArray(ctx.state.attempts);

  checks.push(
    makeCheck(
      "D1.coin",
      "data",
      "H 币余额有效（不是 0）",
      !Number.isFinite(coin) ? "skip" : coin === 0 ? "fail" : "pass",
      Number.isFinite(coin) ? `余额 ${coin}` : "今天还没拿到余额（旧版 state 或还没跑）"
    )
  );

  if (prev && Number.isFinite(prev.coin) && Number.isFinite(coin)) {
    const drop = prev.coin - coin;
    const ratio = prev.coin > 0 ? drop / prev.coin : 0;
    checks.push(
      makeCheck(
        "D2.coinDrop",
        "data",
        "H 币没有异常减少",
        drop > THRESHOLDS.coinDropAbs && ratio > THRESHOLDS.coinDropRatio ? "fail" : "pass",
        `基线 ${prev.coin} -> 现在 ${coin}（变化 ${-drop >= 0 ? "+" : ""}${-drop}）`
      )
    );
  } else {
    checks.push(makeCheck("D2.coinDrop", "data", "H 币没有异常减少", "skip", "缺基线或余额"));
  }

  if (Number.isFinite(prev?.streak) && Number.isFinite(snap.streak) && ctx.state.signOk) {
    const broke = snap.streak === 1 && prev.streak > 1;
    const regressed = snap.streak < prev.streak;
    checks.push(
      makeCheck(
        "D3.streak",
        "data",
        "连签没有中断",
        broke ? "warn" : regressed ? "warn" : "pass",
        broke ? `连签从 ${prev.streak} 变成 1，昨天可能漏签` : `连签 ${prev.streak} -> ${snap.streak}`
      )
    );
  } else {
    checks.push(makeCheck("D3.streak", "data", "连签没有中断", "skip", "缺连签数据"));
  }

  checks.push(makeCheck("D4.noCoin", "data", "没有「完成但没给币」异常", ctx.state.anomaly ? "fail" : "pass", ctx.state.anomaly ? `${ctx.state.anomaly.mode} 声称 +${ctx.state.anomaly.claimed} 实际 ${ctx.state.anomaly.delta}` : "没有异常标记"));

  const shortfalls = attempts.filter((a) => a.shortfall);
  checks.push(makeCheck("D5.shortfall", "data", "奖励与文案没有明显缺口", shortfalls.length ? "warn" : "pass", shortfalls.length ? `${shortfalls.length} 次：${shortfalls.map((a) => `${a.mode} ${a.claimed}->${a.delta}`).join("、")}` : "没有少给记录"));

  const missingAward = attempts.flatMap((a) => asArray(a.missingAward));
  checks.push(makeCheck("D6.missingAward", "data", "完成任务都有奖励文案", missingAward.length ? "warn" : "pass", missingAward.length ? `${missingAward.length} 个：${missingAward.slice(0, 3).join("、")}` : "都有奖励文案"));

  // 只统计「本轮真的执行了任务、但一个 +H币 文案都没解析到」的成功记录；
  // 任务早就完成（本轮 executedCount=0）时 claimed 本来就是 0，不算异常。
  const okNoClaim = attempts.filter((a) => a.ok && a.claimed === 0 && a.executedCount > 0);
  checks.push(makeCheck("D7.awardParse", "data", "奖励文案能被解析", okNoClaim.length ? "warn" : "pass", okNoClaim.length ? `${okNoClaim.length} 次成功执行没解析到 +H币 文案（接口字段可能变了）` : "成功执行的奖励文案都解析到 H 币（或无任务可执行）"));

  if (Number.isFinite(prev?.level) && Number.isFinite(snap.level)) {
    const dropped = snap.level < prev.level || (snap.level === prev.level && Number.isFinite(prev.exp) && Number.isFinite(snap.exp) && snap.exp < prev.exp);
    checks.push(makeCheck("D8.level", "data", "等级经验没有倒退", dropped ? "warn" : "pass", `Lv${prev.level}/${prev.exp} -> Lv${snap.level}/${snap.exp}`));
  } else {
    checks.push(makeCheck("D8.level", "data", "等级经验没有倒退", "skip", "缺等级数据"));
  }

  return checks;
}

function envChecks(ctx) {
  const checks = [];
  checks.push(makeCheck("E1.state", "env", "state.json 可解析", ctx.stateParse.ok ? "pass" : "fail", ctx.stateParse.ok ? "状态文件正常" : `解析失败：${ctx.stateParse.error}`));

  const nodeMajor = ctx.env.nodeMajor;
  checks.push(makeCheck("E2.node", "env", `Node 版本 ≥ ${THRESHOLDS.minNodeMajor}`, nodeMajor >= THRESHOLDS.minNodeMajor ? "pass" : "warn", ctx.env.node));

  const free = ctx.env.diskFreeGB;
  checks.push(
    makeCheck(
      "E3.disk",
      "env",
      "日志盘剩余空间充足",
      free === null ? "skip" : free < THRESHOLDS.diskFailGB ? "fail" : free < THRESHOLDS.diskWarnGB ? "warn" : "pass",
      free === null ? "拿不到磁盘信息" : `${free} GB 可用`
    )
  );

  checks.push(makeCheck("E4.timezone", "env", "时区是 UTC+8", ctx.env.offsetMin === 480 ? "pass" : "warn", `${ctx.env.timeZone}（UTC${ctx.env.offsetMin >= 0 ? "+" : ""}${ctx.env.offsetMin / 60}）`));

  const lastAttempt = asArray(ctx.state.attempts).map((a) => parseLocalTime(a.at)).filter(Boolean).sort((a, b) => b - a)[0];
  const clockSkew = lastAttempt && lastAttempt.getTime() > ctx.now.getTime() + 120000;
  checks.push(makeCheck("E5.clock", "env", "系统时间没有倒退", clockSkew ? "warn" : "pass", clockSkew ? `最近一次执行时间 ${lastAttempt.toLocaleString("zh-CN")} 晚于现在` : `现在 ${ctx.env.nowLocal}`));

  const last = asArray(ctx.history.runs).slice(-1)[0];
  const lastHealth = last ? parseLocalTime(last.at) : null;
  const ageMin = lastHealth ? (ctx.now.getTime() - lastHealth.getTime()) / 60000 : null;
  checks.push(
    makeCheck(
      "E6.heartbeat",
      "env",
      "体检自身在按时运行",
      ageMin === null ? "skip" : ageMin > THRESHOLDS.heartbeatMinutes ? "warn" : "pass",
      ageMin === null ? "还没有历史体检记录" : `上次体检 ${Math.round(ageMin)} 分钟前`
    )
  );

  checks.push(makeCheck("E7.writable", "env", "日志目录可写", ctx.env.logWritable ? "pass" : "fail", ctx.env.logWritable ? "可写" : "不可写"));

  return checks;
}

function buildChecks(ctx) {
  return [...scheduleChecks(ctx), ...credentialChecks(ctx), ...apiChecks(ctx), ...dataChecks(ctx), ...envChecks(ctx)];
}

module.exports = { buildChecks, GROUPS, makeCheck };
