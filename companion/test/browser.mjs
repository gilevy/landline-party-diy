// Real built dashboard + ephemeral Worker + Node companion + local MCP.
// Network AI and microphone are simulated. Nothing is deployed or paired permanently.
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import assert from "node:assert/strict";
import { connect, redeem } from "../src/link.ts";
import { discover, parseServers } from "../src/discovery.ts";
import demo from "../demo/config.ts";

const root = fileURLToPath(new URL("../../",import.meta.url));
const worker = createRequire(root+"worker/package.json");
const dashboard = createRequire(root+"dashboard/dashboard/package.json");
const { Miniflare, convertV4MiniflareOptions } = worker("miniflare");
const { buildSync } = worker("esbuild");
const puppeteer = dashboard("puppeteer-core");
const dir = root+"dashboard/dashboard/dist-live/";
const assets = new Map([["/index.html","text/html"]]);
for (const file of readdirSync(dir+"assets")) {
  assets.set("/assets/"+file,file.endsWith(".js")?"text/javascript":file.endsWith(".css")?"text/css":"font/woff2");
}
const script = buildSync({
  stdin:{resolveDir: root+"worker/backend/src", contents:`
    import app from "./index";
    export {CompanionRoom, KitPresence, TestCallRoom} from "./index";
    export default {
      fetch(req,env,ctx) {
        const url=new URL(req.url);
        if (!url.pathname.startsWith("/v0/")) return env.ASSETS.fetch(req);
        return app.fetch(req, {...env,OPERATOR_ORIGIN:url.origin},ctx);
      }
    };
  `},
  define:{fetch:"fakeAI"},
  banner:{js:`async function fakeAI(url) {
    if (!String(url).startsWith("https://generativelanguage.googleapis.com/")) throw Error("External requests disabled");
    const pair = new WebSocketPair();
    const server = pair[1];
    server.accept();
    let tools;
    server.addEventListener("message", e => {
      const data = JSON.parse(e.data);
      if (data.setup) {
        server.send(JSON.stringify({setupComplete:{}}));
        tools=data.setup.tools?.[0].functionDeclarations;
        if(tools?.length) server.send(JSON.stringify({toolCall:{functionCalls:[{id:"call_test",name:tools[0].name,args:{}}]}}));
      }
      if (data.toolResponse) {
        const {response:result,id}=data.toolResponse.functionResponses[0];
        if(id==="call_test" && tools[1]) setTimeout(()=>server.send(JSON.stringify({toolCall:{functionCalls:[{id:"order",name:tools[1].name,args:{}}]}})),200);
        server.send(JSON.stringify({serverContent:{outputTranscription:{text:result.output||result.status},turnComplete:true}}));
      }
    });
    return new Response(null,{status:101,webSocket:pair[0]});
  }`},
  format:"esm",bundle:true,external:["cloudflare:*"],write:false,
}).outputFiles[0].text;
const bootstrap = randomBytes(32).toString("hex");
const mf = new Miniflare(convertV4MiniflareOptions({
  modules:true,script,host:"127.0.0.1",compatibilityDate:"2026-11-09",
  bindings:{OPERATOR_BOOTSTRAP_TOKEN:bootstrap,GEMINI_LIVE_MODEL:"gemini-3.8-live",GEMINI_API_KEY:"synthetic-only-key"},
  serviceBindings:{ASSETS(request){
    const path=new URL(request.url).pathname;
    const file=assets.has(path)?path:"/index.html";
    return new Response(readFileSync(dir+file),{headers:{"content-type":assets.get(file)}});
  }},
  d1Databases:["CONFIG_DB"],
  durableObjects:{COMPANIONS:{className:"CompanionRoom",useSQLite:true}, KIT_PRESENCE:{className:"KitPresence",useSQLite:true}, TEST_CALL:{className:"TestCallRoom",useSQLite:true}},
}));
const stop = new AbortController();
let browser;
let page;
try {
  const origin=(await mf.ready).origin;
  const db=await mf.getD1Database("CONFIG_DB");
  const migrations=root+"worker/backend/migrations/";
  for (const file of readdirSync(migrations).filter(f=>f.endsWith(".sql")).sort()) {
    const sql=readFileSync(migrations+file,"utf8").replace(/^\s*--.*$/gm,"");
    let statement="";
    for(const line of sql.split("\n")) {
      statement+=line+"\n";
      if (!line.trim().endsWith(";") || (/CREATE TRIGGER/i.test(statement) && line.trim()!=="END;")) continue;
      await db.prepare(statement.trim()).run();
      statement="";
    }
    assert.equal(statement.trim(),"");
  }
  await db.prepare("UPDATE kit SET ai_opt_in=1").run();
  const operator={username:"demo_operator",password:randomBytes(18).toString("hex")};
  const created=await fetch(origin+"/v0/setup/operator",{method:"POST",headers:{origin,"content-type":"application/json","x-yy-bootstrap":bootstrap,"x-yy-request":"1"},body:JSON.stringify(operator)});
  assert.equal(created.status,201);
  const executablePath=process.env.CHROME_BIN||["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome","/usr/bin/chromium","/usr/bin/google-chrome"].find(existsSync);
  browser=await puppeteer.launch({executablePath,headless:true,args:["--use-fake-device-for-media-stream","--use-fake-ui-for-media-stream","--disable-background-networking","--mute-audio"]});
  page=await browser.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror",err=>console.error(err.message));
  const click=async name=>{
    const el=await page.waitForFunction(text=>[...document.querySelectorAll("button,a")].find(e=>e.innerText.trim()===text&&!e.disabled),{},name);
    await el.asElement().click();
  };
  const shot=async name=>{
    if(process.env.SHOT_DIR) await page.screenshot({path:process.env.SHOT_DIR+"/"+name+".png"});
  };
  await page.setViewport({width:1180,height:900});
  await page.goto(origin+"/integrations#companion");
  await page.waitForSelector('[name="username"]');
  await page.type('[name="username"]',operator.username);
  await page.type('[name="password"]',operator.password);
  await page.keyboard.press("Enter");
  await page.waitForSelector('[placeholder="Omarchy desktop"]');
  await page.$eval("#companion",e=>e.scrollIntoView());
  await pause(350);
  await shot("start");
  await page.type('[placeholder="Omarchy desktop"]',"Studio computer");
  await click("Create pairing code");
  await page.waitForFunction(()=>[...document.querySelectorAll("code")].some(c=>/^[a-f0-9]{32}$/.test(c.innerText)));
  const code=await page.evaluate(()=>[...document.querySelectorAll("code")].find(c=>/^[a-f0-9]{32}$/.test(c.innerText)).innerText);
  const token=await redeem(origin,code);
  const {inventory,invoke}=await discover(parseServers(demo),token);
  const connection=connect(origin,token,inventory,stop.signal,invoke);
  const fields=await page.$$('#companion input[type="password"]');
  for (const field of fields) await field.type("01467");
  await click("Save PIN");
  const phone=await page.waitForSelector('#companion a[href*="computer-actions"]',{timeout:16000});
  await page.$eval("#companion",e=>e.scrollIntoView());
  await pause(400);
  await shot("setup");
  await phone.click();
  await page.waitForSelector(".companion-choice input");
  const choices=await page.$$(".companion-choice input");
  assert.equal(choices.length,3);
  await choices[0].click();
  await choices[1].click();
  await page.$eval("#computer-actions",e=>e.scrollIntoView({block:"center"}));
  await pause(300);
  await shot("picker");
  await click("Try it");
  await page.waitForFunction(()=>document.body.innerText.includes("1247.32 USDC"));
  await page.waitForFunction(()=>document.querySelector(".companion-approval h3")?.innerText.includes("SPY"));
  await page.$eval(".companion-approval",e=>e.scrollIntoView({block:"center"}));
  await pause(300);
  await shot("approval");
  await page.type(".companion-approval input","01467");
  await click("Approve once");
  await page.waitForFunction(()=>document.body.innerText.includes("25 USD of SPY"));
  await click("Hang up");
  await click("Save draft");
  await page.waitForFunction(()=>document.body.innerText.includes("Draft saved"));
  const row=await db.prepare("SELECT definition_json FROM flow_revision ORDER BY revision DESC LIMIT 1").first();
  assert.equal(JSON.parse(row.definition_json).steps[0].companionActions.length,2);
  await page.setViewport({width:390,height:844});
  await page.$eval("#computer-actions",e=>e.scrollIntoView({block:"center"}));
  await pause(350);
  await shot("mobile");
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.setViewport({width:1180,height:900});
  await click("Review draft on Flow →");
  const apply=await page.waitForFunction(()=>[...document.querySelectorAll("button")].find(e=>/^Apply 1 draft as revision/.test(e.innerText)));
  const revision=await apply.evaluate(e=>Number(e.innerText.split(" ").at(-1)));
  await apply.asElement().click();
  await click("Apply as revision "+revision);
  await page.waitForFunction(()=>document.body.innerText.includes("is published for this flow"));
  const live=await db.prepare("SELECT definition_json FROM flow_revision WHERE applied=1 AND revision=?").bind(revision).first();
  assert.deepEqual(JSON.parse(live.definition_json).steps[0].companionActions,JSON.parse(row.definition_json).steps[0].companionActions);
  stop.abort();
  await connection;
  console.log("Browser pairing, PIN setup, phone selection, test call, approval, local MCP result, draft, apply and mobile width passed");
} catch (error) {
  if(page) console.error(await page.evaluate(()=>[...document.querySelectorAll("h1,h2,button,[role=alert],.test-call-status")].map(e=>e.innerText).filter(Boolean).slice(-22)).catch(()=>[]));
  throw error;
} finally {
  stop.abort();
  await browser?.close();
  await mf.dispose();
}
