// 本地账号配置读取：优先环境变量 heybox_ck，其次配置文件。
// 配置文件位置：HEYBOX_CONFIG_FILE -> config.local.json -> config.json（都不进版本库）
const fs = require("fs");
const path = require("path");

function resolveHeyboxCk() {
  if (process.env.heybox_ck && process.env.heybox_ck.trim()) return process.env.heybox_ck.trim();

  const candidates = [
    process.env.HEYBOX_CONFIG_FILE,
    path.join(__dirname, "config.local.json"),
    path.join(__dirname, "config.json"),
  ].filter(Boolean);

  for (const file of candidates) {
    let raw = "";
    try {
      raw = fs.readFileSync(file, "utf8").trim();
    } catch {
      continue;
    }
    if (!raw) continue;
    if (raw.startsWith("{")) {
      try {
        const data = JSON.parse(raw);
        const ck = data.heybox_ck || data.cookie || data.heyboxCk;
        if (ck) return String(ck).trim();
      } catch {
        throw new Error(`配置文件 ${file} 不是合法 JSON`);
      }
      continue;
    }
    return raw;
  }

  throw new Error(
    "未配置 heybox_ck：请设置环境变量 heybox_ck，或把账号 Cookie 填进 config.json（格式见 config.example.json）"
  );
}

module.exports = { resolveHeyboxCk };
