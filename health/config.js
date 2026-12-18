// 体检模块配置：路径、阈值、关键词、任务清单。
// 所有路径都能用环境变量覆盖，自测时指到临时目录，不影响真实状态。
const path = require("path");

const ROOT = path.join(__dirname, "..");
const LOG_DIR = process.env.HEYBOX_LOG_DIR || path.join(ROOT, "logs");

const FILES = {
  state: process.env.HEYBOX_STATE_FILE || path.join(LOG_DIR, "state.json"),
  log: process.env.HEYBOX_LOG_FILE || path.join(LOG_DIR, "daily.log"),
  baseline: process.env.HEYBOX_BASELINE_FILE || path.join(LOG_DIR, "baseline.json"),
  history: process.env.HEYBOX_HEALTH_HISTORY || path.join(LOG_DIR, "health_history.json"),
  lock: process.env.HEYBOX_LOCK_FILE || path.join(LOG_DIR, "run.lock"),
  resultSign: path.join(LOG_DIR, "result-sign.json"),
  resultShare: path.join(LOG_DIR, "result-share.json"),
};

// 常驻任务：名字 -> 动作里必须带的参数
const TASKS = [
  { name: "HeyboxPlan", mode: "--mode=plan", kind: "daily" },
  { name: "HeyboxCatchup-1", mode: "--mode=catchup", kind: "daily" },
  { name: "HeyboxCatchup-2", mode: "--mode=catchup", kind: "daily" },
  { name: "HeyboxCatchup-3", mode: "--mode=catchup", kind: "daily" },
];

const THRESHOLDS = {
  deadline: "22:10", // 过了这个点还没完成 = 异常
  firstWindow: "09:00",
  planBy: "10:00", // 过了这个点还没有当天规划 = 异常
  overdueGraceMin: 20, // 计划时刻过多久没执行算异常
  retriesWarn: 3, // 当天失败尝试次数 >= 这个值 -> 警告
  repeatWarn: 2, // 同一个 mode 当天成功执行次数 >= 这个值 -> 警告
  staleLockMin: 90,
  diskFailGB: 2,
  diskWarnGB: 5,
  heartbeatMinutes: 150, // 上次体检超过这个时长 -> 自检可能停了（每小时一轮，容忍偶尔漏一轮）
  coinDropAbs: 1000, // 余额比上次少这么多且比例也超阈值 -> 异常
  coinDropRatio: 0.3,
  minNodeMajor: 18,
};

// 错误文案分类关键词。命中第一组即归类，体检据此给出比“没完成”更具体的原因。
const KEYWORDS = {
  risk: ["封禁", "封号", "禁言", "限制", "违规", "风控", "黑名单", "冻结", "异常账号", "账号异常", "存在风险", "操作频繁", "请稍后再试"],
  auth: ["重新登录", "登录已失效", "登录态", "登录失效", "relogin", "未登录", "token", "凭证"],
  version: ["版本过低", "请升级", "升级客户端", "版本号", "版本不兼容", "低版本"],
  network: ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ECONNABORTED", "socket hang up", "超时", "timeout", "网络"],
  hkey: ["hkey", "签名", "sign", "_rnd", "hkey服务"],
  http: ["HTTP错误", "statusCode", "502", "503", "504"],
};

// 官方应用商店页（腾讯应用宝），用于探测最新版本号。探测失败只记 skip，不算异常。
const VERSION_PROBE = {
  url: "https://a.app.qq.com/o/simple.jsp?pkgname=com.max.xiaoheihe",
  timeoutMs: 8000,
};

module.exports = { ROOT, LOG_DIR, FILES, TASKS, THRESHOLDS, KEYWORDS, VERSION_PROBE };
