import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { discover, parseServers } from "../src/discovery.ts";
import { connect, redeem, workerOrigin } from "../src/link.ts";

test("requires HTTPS outside loopback and refuses paths and URL credentials", () => {
  for (const value of ["http://example.org", "https://user:pass@example.org", "https://example.org/a"]) {
    assert.throws(() => workerOrigin(value));
  }
  assert.equal(workerOrigin("https://example.org/"), "https://example.org");
  assert.throws(() => parseServers([{command: "sh"}]));
  assert.throws(() => parseServers([{command: "/bin/sh", shell: true}]));
});

test("discovers paged tools over stdio and isolates a failed server", { timeout: 6000 }, async () => {
  const result = await discover(parseServers([
    { command: process.execPath, args: ["test/fixture.mjs"] },
    { command: process.execPath, args: ["-e", "process.exit(1)"] },
  ]));
  assert.deepEqual(result.inventory, { servers: 1, failed: 1, tools: 2 });
});

test("redeems a code and reports only counts over a real socket, stopping on revocation", { timeout: 6000 }, async t => {
  const token = "a".repeat(64);
  const code = "b".repeat(32);
  const server = createServer((req, res) => {
    assert.equal(req.url, "/v0/companions/redeem");
    assert.equal(req.headers.authorization, "Bearer " + code);
    res.end(JSON.stringify({ token }));
  });
  const sockets = new WebSocketServer({server});
  sockets.on("connection", (ws, req) => {
    assert.equal(req.url, "/v0/companions/socket");
    assert.equal(req.headers.authorization, "Bearer " + token);
    ws.on("message", data => {
      assert.deepEqual(JSON.parse(data.toString()), {type:"inventory", servers:1, failed:0, tools:2});
      ws.close(4001);
    });
  });
  t.after(() => { for (const ws of sockets.clients) ws.terminate(); sockets.close(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = "http://127.0.0.1:" + address.port;
  const key = await redeem(origin, code);
  assert.equal(await connect(origin, key, {servers:1, failed:0, tools:2}, AbortSignal.timeout(4000)), "revoked");
});

test("only explicit false opts out and changing protection invalidates old flow references", async () => {
  const config = (requirePin?: unknown) => parseServers([{
    command:process.execPath, args:["test/fixture.mjs"],
    actions:[{label:"Read sample", tool:"first", input:{}, requirePin}],
  }]);
  for (const bad of ["false", 0, null, {}]) assert.throws(() => config(bad));
  const action = async (value?: boolean) => (await discover(config(value),"test")).inventory.actions![0];
  const original = await action();
  assert.equal(original.requirePin,true);
  assert.deepEqual(await action(true),original);
  const open = await action(false);
  assert.equal(open.requirePin,false);
  assert.notEqual(open.id,original.id);
});

for (const offset of [-3600000, 3600000]) {
  test("keeps the Worker deadline with clock offset " + offset + " and rejects stale requests", { timeout: 6000 }, async t => {
    const sockets = new WebSocketServer({host:"127.0.0.1",port:0});
    t.after(() => { for (const ws of sockets.clients) ws.terminate(); sockets.close(); });
    const results: Record<string, unknown>[] = [];
    sockets.on("connection", ws => {
      ws.on("message", data => {
        const message = JSON.parse(data.toString());
        if (message.type === "inventory") {
          assert.equal(message.clockSync,true);
          const now = Date.now() + offset;
          ws.send(JSON.stringify({type:"clock",now}));
          for (const delta of [-100,15000]) {
            ws.send(JSON.stringify({type:"invoke", id:"a".repeat(32),request:delta < 0 ? "b".repeat(32) : "c".repeat(32),expires:now+delta}));
          }
        } else {
          results.push(message);
          if (results.length === 2) ws.close(4001);
        }
      });
    });
    await once(sockets,"listening");
    const address = sockets.address();
    assert.ok(address && typeof address === "object");
    const invoked: number[] = [];
    await connect("http://127.0.0.1:"+address.port,"a".repeat(64),{servers:1,tools:1,failed:0},AbortSignal.timeout(3000),async message => {
      invoked.push((message as {expires:number}).expires-Date.now());
      return "ok";
    });
    assert.equal(invoked.length,1);
    assert.ok(invoked[0] > 0 && invoked[0] <= 15000);
    assert.equal(results[0].refused,true);
    assert.equal(results[1].output,"ok");
  });
}

for (const scenario of ["legacy", "clock step", "expired during refresh"]) {
  test("handles " + scenario + " without restarting the action deadline", {timeout:6000}, async t => {
    const sockets = new WebSocketServer({host:"127.0.0.1",port:0});
    t.after(() => { for (const ws of sockets.clients) ws.terminate(); sockets.close(); });
    const realNow = Date.now;
    let localOffset = 0;
    let workerOffset = 0;
    t.mock.method(Date,"now",() => realNow() + localOffset);
    const results: Record<string,unknown>[] = [];
    let inventories = 0;
    sockets.on("connection", ws => {
      const send = (delta: number) => ws.send(JSON.stringify({
        type:"invoke", id:"a".repeat(32), request:String(results.length).repeat(32),
        expires:realNow() + workerOffset + delta,
      }));
      ws.on("message", data => {
        const message = JSON.parse(data.toString());
        if (message.type === "inventory") {
          inventories++;
          if (scenario !== "legacy") {
            if (inventories === 2 && scenario === "expired during refresh") workerOffset += 20000;
            ws.send(JSON.stringify({type:"clock", now:realNow() + workerOffset}));
          }
          if (inventories === 1) send(scenario === "legacy" ? 15100 : 15000);
          return;
        }
        results.push(message);
        if (results.length === 1) {
          if (scenario !== "legacy") localOffset += 20000;
          send(scenario === "legacy" ? -100 : 15000);
        } else if (results.length === 2) {
          send(15000);
        } else ws.close(4001);
      });
    });
    await once(sockets,"listening");
    const address = sockets.address();
    assert.ok(address && typeof address === "object");
    let count = 0;
    await connect("http://127.0.0.1:"+address.port,"a".repeat(64),{servers:1,tools:1,failed:0},
      AbortSignal.timeout(4000), async message => {
        const remaining = (message as {expires:number}).expires - Date.now();
        assert.ok(remaining > 0 && remaining <= 15000);
        count++;
        return "ok";
      });
    assert.equal(inventories, scenario === "legacy" ? 1 : 2);
    assert.equal(count, scenario === "clock step" ? 3 : 2);
    assert.deepEqual(results.map(r => r.refused ? "refused" : r.output),
      ["ok", scenario === "clock step" ? "ok" : "refused", "ok"]);
  });
}

test("distinguishes local refusals from uncertain tool outcomes", async () => {
  const {inventory,invoke} = await discover(parseServers([{
    command:process.execPath, args:["test/fixture.mjs"],
    actions:[{label:"Read test",tool:"first",input:{}}],
  }]), "test");
  const message = {type:"invoke", request:"a".repeat(32), id:inventory.actions![0].id, expires:Date.now()+15000};
  assert.equal(await invoke({...message,id:"bad"}),false);
  assert.equal(await invoke({...message,expires:Date.now()-1}),false);
  const first = invoke(message);
  assert.equal(await invoke({...message,request:"b".repeat(32)}),false);
  // The fixture exits on tools/call, so execution cannot be ruled out.
  assert.equal(await first,null);
  assert.equal(await invoke(message),false);
});

test("refuses a request that expires while opening the MCP session", async t => {
  const {inventory,invoke} = await discover(parseServers([{
    command:process.execPath, args:["test/fixture.mjs"],
    actions:[{label:"Read test",tool:"first",input:{}}],
  }]),"test");
  const now = Date.now();
  let offset = 0;
  t.mock.method(Date,"now",() => now + offset);
  const pending = invoke({type:"invoke", request:"c".repeat(32), id:inventory.actions![0].id, expires:now+15000});
  offset = 16000;
  assert.equal(await pending,false);
});
