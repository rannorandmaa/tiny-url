// Run with: npm test
// Starts the real server.js against a fake Kubernetes API. No cluster needed.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");

const BASE_URL = "https://short.test/tiny";
let dir, tokenFile;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiny-url-"));
  tokenFile = path.join(dir, "token");
  fs.writeFileSync(tokenFile, "k8s-token\n");
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function freePort() {
  const server = http.createServer();
  const port = await listen(server);
  server.close();
  await once(server, "close");
  return port;
}

// Fake ConfigMap endpoint. "data" is left out when empty, like the real API.
async function fakeKubernetes(t, data = {}) {
  const k8s = { data, patches: [], fail: false };
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (k8s.fail) return res.writeHead(500).end("broken");
    if (req.headers.authorization !== "Bearer k8s-token") return res.writeHead(401).end();
    if (req.method === "PATCH") {
      if (req.headers["content-type"] !== "application/merge-patch+json") return res.writeHead(415).end();
      const patch = JSON.parse(body);
      k8s.patches.push(patch);
      Object.assign(k8s.data, patch.data);
    }
    res.end(JSON.stringify(Object.keys(k8s.data).length ? { data: k8s.data } : {}));
  });
  k8s.url = `http://127.0.0.1:${await listen(server)}/configmap`;
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return k8s;
}

// Windows has no real SIGTERM: kill() ends the process before it can write its
// coverage data. This makes the app run its own SIGTERM handler on a message.
const onStop = 'data:text/javascript,process.on("message",()=>process.emit("SIGTERM"))';

function spawnApp(t, env) {
  const child = spawn(process.execPath, ["--import", onStop, path.join(__dirname, "server.js")], {
    env: { ...process.env, TOKEN: "secret", BASE_URL, K8S_TOKEN_FILE: tokenFile, ...env },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  child.stop = () => {
    if (child.connected) child.send("stop", () => {});
    return child.closed;
  };
  child.output = "";
  child.stdout.on("data", (d) => (child.output += d));
  child.stderr.on("data", (d) => (child.output += d));
  child.closed = once(child, "close").then(([code]) => code);
  t.after(child.stop);
  return child;
}

async function startApp(t, k8s) {
  const port = await freePort();
  const child = spawnApp(t, { PORT: port, CONFIGMAP_URL: k8s.url });
  await Promise.race([
    once(child.stdout, "data"),
    child.closed.then((code) => assert.fail(`app exited with ${code}: ${child.output}`)),
  ]);
  const request = async (urlPath, options) => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, { redirect: "manual", ...options });
    return { status: res.status, text: (await res.text()).trim(), location: res.headers.get("location") };
  };
  return {
    request,
    post: (body, authorization = "Bearer secret", urlPath = "/tiny") =>
      request(urlPath, { method: "POST", body, headers: authorization ? { authorization } : {} }),
    stop: child.stop,
  };
}

const codeOf = (res) => res.text.split("/").pop();

test("creates a 10 character link, saves it and redirects", async (t) => {
  const k8s = await fakeKubernetes(t);
  const app = await startApp(t, k8s);

  const created = await app.post("123.123.123.123");
  assert.equal(created.status, 201);
  assert.match(created.text, /^https:\/\/short\.test\/tiny\/[a-z0-9]{10}$/);
  assert.deepEqual(k8s.data, { [codeOf(created)]: "http://123.123.123.123/" });

  for (const method of ["GET", "HEAD"]) {
    const res = await app.request(`/tiny/${codeOf(created)}`, { method });
    assert.equal(res.status, 302);
    assert.equal(res.location, "http://123.123.123.123/");
  }
});

test("normalizes URLs", async (t) => {
  const k8s = await fakeKubernetes(t);
  const app = await startApp(t, k8s);
  const cases = {
    "example.com": "http://example.com/",
    "localhost:3000/x": "http://localhost:3000/x",
    "  https://example.com/trim \n": "https://example.com/trim",
    "HTTPS://EXAMPLE.com/Path": "https://example.com/Path",
    "https://example.com/a?b=1&c=2#d": "https://example.com/a?b=1&c=2#d",
    "https://example.com/õ": "https://example.com/%C3%B5",
  };
  for (const [input, expected] of Object.entries(cases)) {
    const res = await app.post(input);
    assert.equal(res.status, 201, input);
    assert.equal(k8s.data[codeOf(res)], expected, input);
  }
});

test("rejects invalid and oversized input without saving", async (t) => {
  const k8s = await fakeKubernetes(t);
  const app = await startApp(t, k8s);
  for (const input of ["", "   ", "not a url", "javascript:alert(1)", "javascript://x/%0aalert(1)", "ftp://example.com"]) {
    assert.equal((await app.post(input)).status, 400, JSON.stringify(input));
  }
  assert.equal((await app.post("a".repeat(8193))).status, 413);
  assert.equal(k8s.patches.length, 0);
});

test("requires the token to create links", async (t) => {
  const k8s = await fakeKubernetes(t);
  const app = await startApp(t, k8s);
  for (const authorization of [null, "Bearer wrong", "secret", "Bearer "]) {
    assert.equal((await app.post("example.com", authorization)).status, 401, String(authorization));
  }
  assert.equal(k8s.patches.length, 0);
});

test("reuses the code for the same URL, even when posted at once", async (t) => {
  const k8s = await fakeKubernetes(t);
  const app = await startApp(t, k8s);
  const results = await Promise.all(Array.from({ length: 10 }, () => app.post("example.com")));
  results.push(await app.post("http://example.com/"));
  assert.equal(new Set(results.map((r) => r.text)).size, 1);
  assert.equal(k8s.patches.length, 1);
  assert.notEqual((await app.post("example.org")).text, results[0].text);
});

test("returns 404 for unknown paths and codes", async (t) => {
  const app = await startApp(t, await fakeKubernetes(t, { abcdefgh: "https://example.com/" }));
  for (const urlPath of ["/", "/tiny", "/tiny/", "/tiny/aaaaaaaa", "/tiny/abc", "/tiny/abcdefg1", "/tiny/abcdefghi", "/tiny/abcdefgh01", "/tiny/abcdefgh012", "/tiny/ABCDEFGH", "/tiny/abcdefgh/x", "/tinyabcdefgh"]) {
    assert.equal((await app.request(urlPath)).status, 404, urlPath);
  }
  assert.equal((await app.request("/tiny/abcdefgh", { method: "DELETE" })).status, 404);
});

test("accepts a trailing slash on POST and a query on short links", async (t) => {
  const app = await startApp(t, await fakeKubernetes(t, { abcdefgh: "https://example.com/" }));
  assert.equal((await app.post("example.org", "Bearer secret", "/tiny/")).status, 201);
  assert.equal((await app.request("/tiny/abcdefgh?utm=1")).location, "https://example.com/");
});

test("answers the health check", async (t) => {
  const app = await startApp(t, await fakeKubernetes(t));
  assert.equal((await app.request("/healthz")).status, 200);
});

test("keeps links after a restart", async (t) => {
  const k8s = await fakeKubernetes(t);
  const first = await startApp(t, k8s);
  const created = await first.post("example.com");
  await first.stop();

  const second = await startApp(t, k8s);
  assert.equal((await second.request(`/tiny/${codeOf(created)}`)).location, "http://example.com/");
  assert.equal((await second.post("example.com")).text, created.text);
});

test("reports a failed save and recovers", async (t) => {
  const k8s = await fakeKubernetes(t);
  const app = await startApp(t, k8s);
  k8s.fail = true;
  assert.equal((await app.post("example.com")).status, 500);
  k8s.fail = false;
  const retry = await app.post("example.com");
  assert.equal(retry.status, 201);
  assert.deepEqual(k8s.data, { [codeOf(retry)]: "http://example.com/" });
});

test("does not start without a token or without its links", async (t) => {
  const k8s = await fakeKubernetes(t);
  const noToken = spawnApp(t, { TOKEN: "", PORT: await freePort(), CONFIGMAP_URL: k8s.url });
  assert.notEqual(await noToken.closed, 0);
  assert.match(noToken.output, /TOKEN is required/);

  k8s.fail = true;
  const noLinks = spawnApp(t, { PORT: await freePort(), CONFIGMAP_URL: k8s.url });
  assert.notEqual(await noLinks.closed, 0);
  assert.match(noLinks.output, /Kubernetes API 500/);
});
