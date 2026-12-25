import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { cleanup } from "./personal-cleanup.mjs";
import { fixtureStage } from "./pilot-account.mjs";

let result = {ok:false,stage:"Windows fixture launch"};
try {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 65536) throw new Error();
  }
  const input = JSON.parse(raw);
  if (input.origin !== "http://127.0.0.1:5198" || !/@example\.test$/i.test(input.email)) throw new Error();
  const receipt = {};
  async function verify(script, payload) {
    const child = spawn("python", ["-B",fileURLToPath(new URL(script, import.meta.url))], {
      windowsHide:true, stdio:["pipe","pipe","ignore"],
      env:{...process.env, PYTHONUTF8:"1", NO_PROXY:"127.0.0.1,localhost",
        PYTHONPATH:resolve(dirname(process.env.OMNILIST_REGULAR_EXE),"../test-tools")},
    });
    let reply = "";
    child.stdout.on("data",chunk => { if (reply.length < 8192) reply += chunk; });
    child.stdin.on("error",() => {});
    child.stdin.end(payload);
    const [code] = await once(child,"close");
    const parsed = JSON.parse(reply);
    if (parsed.ok && !code && Object.values(parsed).every(value => ["number","boolean"].includes(typeof value))) {
      delete parsed.ok;
      Object.assign(receipt,parsed);
    } else {
      if (/^[a-zA-Z0-9 _-]{1,50}$/.test(parsed.stage))
        result = {ok:false,...receipt,stage:parsed.stage};
      throw new Error();
    }
  }
  try {
    Object.assign(receipt, await cleanup(input, fixture =>
      verify("./personal_cleanup_ui.py", JSON.stringify({fixture}))));
  } catch {
    if (result.stage === "Windows fixture launch" && /^[a-zA-Z0-9 _-]{1,50}$/.test(fixtureStage()))
      result.stage=fixtureStage();
    throw new Error();
  }
  for (const script of ["./personal_return_link.py","./personal_windows.py"]) {
    await verify(script,raw);
  }
  result = {ok:true,...receipt};
} catch { /* Never print test input, cookies, handoff links or exception bodies. */ }
console.log(JSON.stringify(result));
if (!result.ok) process.exitCode = 1;
