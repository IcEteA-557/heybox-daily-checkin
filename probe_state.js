const { HeyboxAccount, HeyboxAppClient } = require("./src/heybox");
const { resolveHeyboxCk } = require("./local-config");

(async () => {
  const CK = resolveHeyboxCk();
  if (!CK) throw new Error("heybox_ck 为空");
  const acct = new HeyboxAccount(CK);
  console.log("== heyboxId:", acct.heyboxId, "imei:", acct.imei, "device:", acct.deviceInfo);

  const client = new HeyboxAppClient(acct, { runtime: { version: "", build: "" } });

  const list = await client.getJson("/task/list_v2/");
  console.log("== /task/list_v2/ status:", list && list.status, "msg:", list && list.msg);
  console.log("== result keys:", Object.keys((list && list.result) || {}).join(","));
  console.log(JSON.stringify(list && list.result).slice(0, 3000));

  const st = await client.getJson("/task/sign_v3/get_sign_state");
  console.log("== /task/sign_v3/get_sign_state:", JSON.stringify(st).slice(0, 1000));
})().catch((e) => {
  console.error("ERR:", e.message);
  process.exit(1);
});
