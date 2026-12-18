// 体检数据采集：任务计划、状态文件、日志、环境、基线、版本探测。
// 只读，不修改任何业务文件；唯一会写的是健康历史（由 check_daily_health.js 负责）。
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { FILES, TASKS, VERSION_PROBE, THRESHOLDS } = require("./config");

const GB = 1024 * 1024 * 1024;

function readJson(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    return { ok: true, value: JSON.parse(raw), raw };
  } catch (error) {
    return { ok: false, value: null, raw: "", error: error.message };
  }
}

function readTail(file, maxBytes = 256 * 1024) {
  try {
    const fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString("utf8");
  } catch {
    return "";
  }
}

// 只取“今天的日志段”：最后一个 `===== YYYY/MM/DD` 之后的内容。
function readTodayLog(today) {
  const text = readTail(FILES.log);
  if (!text) return { lines: [], found: false };
  const marker = today.replace(/-/g, "/");
  const idx = text.lastIndexOf(`===== ${marker}`);
  if (idx < 0) return { lines: [], found: false };
  return { lines: text.slice(idx).split(/\r?\n/), found: true };
}

function queryTasks(extraNames = []) {
  const names = [...new Set([...TASKS.map((item) => item.name), ...extraNames])];
  const ps = [
    "$ProgressPreference='SilentlyContinue'",
    "$ErrorActionPreference='SilentlyContinue'",
    `$names=@(${names.map((n) => `'${n}'`).join(",")})`,
    "$out=@()",
    "foreach($n in $names){",
    "  $t=Get-ScheduledTask -TaskName $n",
    "  if(-not $t){ $out += [pscustomobject]@{name=$n;exists=$false}; continue }",
    "  $i=Get-ScheduledTaskInfo -TaskName $n",
    "  $next=''; if($i.NextRunTime){ $next=$i.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss') }",
    "  $last=''; if($i.LastRunTime){ $last=$i.LastRunTime.ToString('yyyy-MM-dd HH:mm:ss') }",
    "  $act=''; if($t.Actions.Count -gt 0){ $act=\"$($t.Actions[0].Execute) $($t.Actions[0].Arguments)\" }",
    "  $out += [pscustomobject]@{name=$n;exists=$true;state=[string]$t.State;enabled=[bool]$t.Settings.Enabled;nextRun=$next;lastRun=$last;lastResult=$i.LastTaskResult;action=$act}",
    "}",
    "@($out) | ConvertTo-Json -Depth 5 -Compress",
  ].join("\n");
  const encoded = Buffer.from(ps, "utf16le").toString("base64");
  try {
    const raw = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { encoding: "utf8", timeout: 30000, windowsHide: true }
    ).replace(/^\uFEFF/, "").trim();
    const list = JSON.parse(raw || "[]");
    return { ok: true, list: Array.isArray(list) ? list : [list] };
  } catch (error) {
    return { ok: false, list: [], error: String(error.message || error) };
  }
}

function collectEnv(now = new Date()) {
  const env = {
    now: now.toISOString(),
    nowLocal: now.toLocaleString("zh-CN", { hour12: false }),
    node: process.version,
    nodeMajor: Number(process.versions.node.split(".")[0]),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "",
    offsetMin: -now.getTimezoneOffset(),
    diskFreeGB: null,
    logWritable: false,
    stateParse: readJson(FILES.state),
  };
  try {
    const stat = fs.statfsSync(path.dirname(FILES.state));
    env.diskFreeGB = Number(((stat.bfree * stat.bsize) / GB).toFixed(2));
  } catch {
    /* 部分 Windows 环境没有 statfs，跳过 */
  }
  try {
    fs.accessSync(path.dirname(FILES.log), fs.constants.W_OK);
    env.logWritable = true;
  } catch {
    env.logWritable = false;
  }
  return env;
}

// 轻量版本探测：抓应用宝页面里的版本号。失败只记 skip。
async function probeLatestVersion() {
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), VERSION_PROBE.timeoutMs));
  try {
    const fetchPromise = fetch(VERSION_PROBE.url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      signal: AbortSignal.timeout(VERSION_PROBE.timeoutMs),
    }).then((res) => res.text());
    const html = await Promise.race([fetchPromise, timeout]);
    if (!html) return { status: "skip", reason: "探测超时" };
    const patterns = [
      // 应用宝页面是 Next.js，itemData 里紧跟 pkg_name 的 version_name 才是本应用
      /"pkg_name"\s*:\s*"com\.max\.xiaoheihe"[\s\S]{0,600}?"version_name"\s*:\s*"([\d.]+)"/,
      /版本[号]?[:：]\s*([\d.]+)/,
      /"versionName"\s*:\s*"([\d.]+)"/,
      /最新版本[:：]\s*([\d.]+)/,
    ];
    for (const re of patterns) {
      const hit = html.match(re);
      if (hit) return { status: "ok", latest: hit[1], source: VERSION_PROBE.url };
    }
    return { status: "skip", reason: "页面里没解析到版本号" };
  } catch (error) {
    return { status: "skip", reason: String(error.message || error) };
  }
}

function readBaseline() {
  const parsed = readJson(FILES.baseline);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") return { days: {} };
  return { days: parsed.value.days && typeof parsed.value.days === "object" ? parsed.value.days : {} };
}

// 找今天之前最近一天的快照
function previousSnapshot(baseline, today) {
  const dates = Object.keys(baseline.days).filter((d) => d < today).sort();
  if (!dates.length) return null;
  const date = dates[dates.length - 1];
  return { date, snapshot: baseline.days[date] };
}

function readHistory() {
  const parsed = readJson(FILES.history);
  if (!parsed.ok || !parsed.value) return { runs: [] };
  return { runs: Array.isArray(parsed.value.runs) ? parsed.value.runs : [] };
}

function classifyError(text) {
  const s = String(text || "");
  const order = ["risk", "auth", "version", "network", "hkey", "http"];
  const names = { risk: "风控/限制", auth: "登录态", version: "版本", network: "网络", hkey: "签名服务", http: "HTTP" };
  for (const key of order) {
    const words = require("./config").KEYWORDS[key];
    if (words.some((w) => s.toLowerCase().includes(String(w).toLowerCase()))) return { key, label: names[key] };
  }
  return { key: "unknown", label: "未知" };
}

function parseLocalTime(value) {
  if (!value) return null;
  const d = new Date(String(value).replace(/-/g, "/").replace("T", " "));
  return Number.isNaN(d.getTime()) ? null : d;
}

function hmToDate(hm, now = new Date()) {
  const [h, m] = String(hm).split(":").map(Number);
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  return d;
}

function compareVersion(a, b) {
  const pa = String(a || "").split(".").map(Number);
  const pb = String(b || "").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

module.exports = {
  GB,
  THRESHOLDS,
  readJson,
  readTodayLog,
  queryTasks,
  collectEnv,
  probeLatestVersion,
  readBaseline,
  previousSnapshot,
  readHistory,
  classifyError,
  parseLocalTime,
  hmToDate,
  compareVersion,
  FILES,
};
