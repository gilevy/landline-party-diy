// Local integration test. Uses only synthetic messages and an in-memory Worker.
// Run npm ci in both worker and companion first.
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { connect, redeem } from "../src/link.ts";
import { discover, parseServers } from "../src/discovery.ts";
import demo from "../demo/config.ts";

const worker = createRequire(new URL("../../worker/package.json", import.meta.url));
const { Miniflare, convertV4MiniflareOptions } = worker("miniflare");
const { buildSync } = worker("esbuild");

// The test runner acts as the provider and the keypad. It enters the same
// handler used in both kit and browser calls. No test-only route ships.
const entry = `
import { DurableObject } from "cloudflare:workers";
import { actionsFor, CallActions } from "./provider/companion";
import { createVoiceSession } from "./provider/voice";
export { default, CompanionRoom, KitPresence, TestCallRoom } from "./index";
export class Runner extends DurableObject {
  async available(refs) {
    return (await actionsFor(this.env, refs)).map(a=>a.ref);
  }
  async exercise(refs, provider) {
    const selected = await actionsFor(this.env, refs);
    const setup = createVoiceSession(provider, {GEMINI_LIVE_MODEL:"gemini-3.8-live"}, {
      actions:selected, handset:true, prompt:"Sample", language:"en-US", voice:null, transcribe:false
    });
    const sent = [];
    const prompts = [];
    const actions = new CallActions(this.env, provider, selected, {
      current: () => true, send: m => sent.push(m), clear: () => {},
      confirm: async prompt => { prompts.push(prompt.label); return true; }
    });
    try {
      for (let i=0; i<refs.length; i++) {
        const call = {name:"companion_" + i, call_id:"demo_" + i, arguments:i === 0 ? "" : "{}",type:"function_call"};
        const frame = provider === "gemini" ? {toolCall:{functionCalls:[{id:call.call_id,name:call.name,...(i === 0 ? {} : {args:{}})}]}} :
          provider === "xai" ? {...call,type:"response.function_call_arguments.done"} :
          {type:"response.done", response:{status:"completed",output:[call]}};
        actions.event(frame);
        actions.event(frame);
        if (provider === "xai") actions.event({type:"response.done", response:{status:"completed",output:[call]}});
        await new Promise(r => setTimeout(r,5));
        // Exercise real 16 kHz touch tones on one approval and rotary messages on the rest.
        const silence = new Uint8Array(410*4*2);
        const dtmf = i===1 && provider==="gemini";
        if (dtmf) {
          for(const [low,high] of [[941,1336],[697,1209],[852,1477],[852,1336],[770,1336]]) {
            const tone = Int16Array.from({length:410*4},(_,n)=>{
              const t=2*Math.PI*n/16000;
              return Math.round(5200*(Math.sin(t*low)+Math.sin(t*high)));
            });
            if(actions.audio(silence).length || actions.audio(new Uint8Array(tone.buffer)).length) throw Error("Unmuted PIN");
          }
        } else if (i !== 0) for (const digit of "01985") actions.digit(digit);
        const deadline=Date.now()+18000;
        while(actions.muted && Date.now()<deadline) await new Promise(r=>setTimeout(r,20));
        // One muted release frame, one buffered for detection, then normal output resumes.
        if(actions.audio(silence).length || actions.audio(silence).length || actions.audio(silence).length !== 1) throw Error("PIN tail");
      }
      return {sent, prompts, setup: setup.session.setupMessages};
    } finally { actions.close(); }
  }
}`;
const script = buildSync({
  stdin: {contents:entry, resolveDir:fileURLToPath(new URL("../../worker/backend/src", import.meta.url))},
  format:"esm", bundle:true, external:["cloudflare:*"], write:false,
}).outputFiles[0].text;
const mf = new Miniflare(convertV4MiniflareOptions({
  modules:true, script, host:"127.0.0.1", compatibilityDate:"2026-11-09",
  bindings:{OPERATOR_BOOTSTRAP_TOKEN:"synthetic-only-local-credential-0123456789"},
  durableObjects:{COMPANIONS:{className:"CompanionRoom",useSQLite:true}, RUNNER:{className:"Runner",useSQLite:true}},
}));
const stop = new AbortController();
try {
  const origin = (await mf.ready).origin;
  const ns = await mf.getDurableObjectNamespace("COMPANIONS");
  const room = ns.get(ns.idFromName("household"));
  const runners = await mf.getDurableObjectNamespace("RUNNER");
  const runner = runners.get(runners.idFromName("calls"));
  const ticket = await room.issue("Test computer");
  const token = await redeem(origin, ticket.code);

  const { inventory, invoke } = await discover(parseServers(demo),token);
  assert.equal(inventory.actions?.length,3);
  const connection = connect(origin,token,inventory,stop.signal,invoke);
  for (let n=0;n<100 && !(await room.listDevices())[0]?.inventory;n++) await pause(30);
  const [device] = await room.listDevices();
  assert.equal(device.inventory.tools,2);
  const refs = device.inventory.actions.map(a => device.id + "." + a.id);
  assert.equal((await room.invoke(refs[1],device.inventory.actions[1].label,null)).status,"unavailable");
  assert.match((await room.invoke(refs[0],device.inventory.actions[0].label,null)).output,/1247.32 USDC/);
  assert.deepEqual(await runner.available(refs),[refs[0]]);
  assert.ok(await room.setPin("01985"));
  const protectedAction = pin => room.invoke(refs[1],device.inventory.actions[1].label,pin);
  for(let n=0;n<4;n++) assert.equal((await protectedAction("00000")).status,"denied");
  assert.equal((await protectedAction("00000")).status,"locked");
  assert.equal((await protectedAction("01985")).status,"locked");
  assert.ok(await room.setPin("01985"));
  for (const provider of ["openai","xai","gemini"]) {
    const result = await runner.exercise(refs,provider);
    assert.equal(result.prompts.length,2);
    assert.ok(result.prompts.every(p=>!JSON.stringify(p).includes("balance")));
    assert.ok(result.setup[0].includes("companion_2"));
    const sent = JSON.stringify(result.sent);
    assert.match(sent,/1247.32 USDC/);
    assert.match(sent,/25 USD of SPY/);
    assert.match(sent,/25 USD of VTI/);
    assert.ok(!sent.includes("01985"));
    if (provider === "gemini") {
      assert.equal(result.sent.filter(m => m.toolResponse).length,3);
    } else {
      assert.deepEqual(result.sent.map(m => m.type), Array(3).fill(["input_audio_buffer.clear","conversation.item.create","response.create"]).flat());
    }
    console.log(provider,"synthetic call passed");
  }
  await room.revoke(device.id);
  assert.equal(await connection,"revoked");
  assert.equal(await connect(origin,token,inventory,AbortSignal.timeout(3000)),"revoked");
  console.log("Revocation and refused reconnect passed");
} finally {
  stop.abort();
  await mf.dispose();
}
