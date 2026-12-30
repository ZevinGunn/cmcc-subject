const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { PassThrough, Readable, Writable } = require("node:stream");
const { test } = require("node:test");

// 截获入口注册的处理器，所有文件和上游均使用合成数据。
function loadEntry(t, entry, port) {
  let handle;
  t.mock.method(http, "createServer", (handler) => ({
    listen(actual) {
      assert.equal(actual, port);
      handle = handler;
    },
  }));
  t.mock.method(fs, "stat", (file, cb) => cb(null, { isFile: () => file.endsWith(".html") }));
  t.mock.method(fs, "createReadStream", (file) => Readable.from([path.basename(file)]));
  const request = (options, respond) => {
    const req = new PassThrough();
    req.setTimeout = () => {};
    req.resume();
    req.on("end", () => {
      const response = Readable.from([options.path]);
      response.statusCode = 202;
      response.headers = {};
      respond(response);
    });
    return req;
  };
  t.mock.method(http, "request", request);
  t.mock.method(https, "request", request);
  require("../" + entry);
  return (url, method = "GET") => new Promise((resolve, reject) => {
    const req = Object.assign(Readable.from([]), { method, url, headers: {} });
    const result = { body: "" };
    const res = new Writable({
      write(chunk, _encoding, cb) { result.body += chunk; cb(); },
    });
    res.writeHead = (status, headers) => Object.assign(result, { status, headers });
    res.once("finish", () => resolve(result));
    res.once("error", reject);
    handle(req, res);
  });
}

for (const [entry, port, page] of [
  ["proxy-server.js", 3000, "arpu.html"],
  ["proxy-server2.js", 3001, "productSearch.html"],
]) {
  test(entry + " 保留独立首页、健康检查和上游路由", async (t) => {
    const send = loadEntry(t, entry, port);
    const root = await send("/?v=1");
    assert.equal(root.status, 200);
    assert.equal(root.body, page);
    assert.match(root.headers["Content-Type"], /^text\/html/);
    assert.equal((await send("/favicon.ico")).status, 204);
    assert.equal((await send("/proxy/mock?q=fixture")).body, "/mock?q=fixture");
    assert.equal((await send("/res/a.js")).body, "/app/channel-web/res/a.js");
    const health = await send("/api/health?check");
    if (port === 3000) {
      assert.equal(health.status, 200);
      assert.equal(health.headers["Cache-Control"], "no-store");
      assert.equal(JSON.parse(health.body).service, "arpu-proxy");
      const post = await send("/api/health", "POST");
      assert.equal(post.status, 405);
      assert.equal(post.headers.Allow, "GET");
    } else {
      assert.equal(health.status, 202);
      assert.equal(health.body, "/api/health?check");
    }
  });
}
