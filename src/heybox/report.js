const crypto = require("crypto");
const { DATA_BASE, OK_STATE } = require("./constants");
const { tools } = require("../core");

const PATH_DATA_REPORT = "/account/data_report/";
const PATH_DATA_REPORT_WEB = "/account/data_report_web/";
const PATH_SHARE_TAP = "/share/behavior/tap";
const PATH_SHARE_SUCCESS = "/share/behavior/success";
const SHARE_EVENT_PLATFORM = "WechatSession";
// 上报「点了分享」到「分享成功」之间的随机等待：真人点完分享、选好友、返回大概就是这个量级。
// 固定 2000ms 太整齐，容易看出是机器，这里给 2.5~7.5 秒的均匀随机。
const SHARE_TAP_WAIT_MIN_MS = 2500;
const SHARE_TAP_WAIT_MAX_MS = 7500;
const WEB_REPORT_PUBLIC_KEY = [
  "-----BEGIN PUBLIC KEY-----",
  "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDZgjVwAiKTjZ55nG+mW6r3TSU4",
  "ECvNYqDMIS/bhCj2QaH5GI/KZb2TBp+CBvUj9SLFnmJQ0kzHzHoGZCQ88VevCffF7JePGF9cmKQqotlfTKbV4oxV5iLz7JSG6b/Vg7AXtrTolNtWsa8HiB0tI0YClYaQlOXm4UxLeSxQwSFETwIDAQAB",
  "-----END PUBLIC KEY-----",
].join("\n");
const WEB_REPORT_IV = "abcdefghijklmnop";
const WEB_REPORT_KEY_CHARS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
const WEB_REPORT_SESSION_ID = `session-${crypto.randomUUID()}`;

function buildShareEventReport(action, source, extra = {}) {
  return JSON.stringify({
    events: [
      {
        type: action === "tap" ? "4" : "3",
        path: action === "tap" ? PATH_SHARE_TAP : PATH_SHARE_SUCCESS,
        time: String(Math.floor(Date.now() / 1000)),
        addition: {
          ...extra,
          src: source,
          plat: SHARE_EVENT_PLATFORM,
        },
      },
    ],
  });
}

function isOkPayload(payload) {
  return tools.toText(payload?.status) === OK_STATE;
}

function randomBetween(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function randomWebReportKey() {
  let key = "";
  while (key.length < 16) {
    key += WEB_REPORT_KEY_CHARS[Math.floor(Math.random() * WEB_REPORT_KEY_CHARS.length)];
  }
  return key;
}

function md5(input) {
  return crypto.createHash("md5").update(String(input)).digest("hex");
}

function encryptWebReport(payload) {
  const aesKey = randomWebReportKey();
  const timeSec = Math.floor(Date.now() / 1000);
  const cipher = crypto.createCipheriv(
    "aes-128-cbc",
    Buffer.from(aesKey),
    Buffer.from(WEB_REPORT_IV),
  );
  const data = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]).toString("base64");
  const key = crypto.publicEncrypt(
    {
      key: WEB_REPORT_PUBLIC_KEY,
      padding: crypto.constants.RSA_PKCS1_PADDING,
    },
    Buffer.from(aesKey),
  ).toString("base64");
  return {
    sid: md5(data + timeSec) + md5(key),
    key,
    data,
    timeSec,
  };
}

async function postWebEncryptedReport(webClient, reportPayload, extraQuery = {}) {
  const encrypted = encryptWebReport(reportPayload);
  return webClient.postJson(PATH_DATA_REPORT_WEB, {
    query: {
      type: 104,
      time_: encrypted.timeSec,
      session_id: WEB_REPORT_SESSION_ID,
      ...extraQuery,
    },
    body: {
      sid: encrypted.sid,
      key: encrypted.key,
      data: encrypted.data,
    },
    retries: 0,
  });
}

async function sendShareEvents(appClient, source, extra = {}) {
  const sessionId = crypto.randomUUID();
  for (const action of ["tap", "success"]) {
    const resp = await appClient.postEncryptedForm(
      PATH_DATA_REPORT,
      buildShareEventReport(action, source, extra),
      { type: "104", session_id: sessionId },
      { baseUrl: DATA_BASE },
    );
    if (!isOkPayload(resp)) {
      throw new Error(`分享 ${action} 上报失败 status=${tools.toText(resp?.status)} msg=${tools.toText(resp?.msg)}\nbody=${tools.responseBody(resp)}`);
    }
    if (action === "tap") {
      const waitMs = randomBetween(SHARE_TAP_WAIT_MIN_MS, SHARE_TAP_WAIT_MAX_MS);
      tools.log(`分享 tap 已上报，随机等待 ${(waitMs / 1000).toFixed(1)}s 后再报 success`);
      await tools.sleep(waitMs);
    }
  }
}

async function sendWebShareEvent(webClient, action = "visit", source = "/store/roll_room_v2", extra = {}) {
  const timeSec = String(Math.floor(Date.now() / 1000));
  const payload = {
    events: [
      {
        time: timeSec,
        path: `/web_share/${action}`,
        type: "1",
        addition: {
          open_source: source,
          page_identifier: JSON.stringify(extra),
        },
      },
    ],
  };
  const resp = await postWebEncryptedReport(webClient, payload);
  if (!isOkPayload(resp)) {
    throw new Error(`web_share ${action} 上报失败 status=${tools.toText(resp?.status)} msg=${tools.toText(resp?.msg)}\nbody=${tools.responseBody(resp)}`);
  }
  return resp;
}

module.exports = {
  PATH_DATA_REPORT,
  PATH_DATA_REPORT_WEB,
  PATH_SHARE_TAP,
  PATH_SHARE_SUCCESS,
  SHARE_EVENT_PLATFORM,
  buildShareEventReport,
  encryptWebReport,
  postWebEncryptedReport,
  isOkPayload,
  sendShareEvents,
  sendWebShareEvent,
};
