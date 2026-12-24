const http = require("node:http");
const { randomInt, createHash, timingSafeEqual } = require("node:crypto");
const { readFileSync } = require("node:fs");

const {
  TOKEN,
  BASE_URL = "https://ranno.cc/tiny",
  PORT = 8080,
  CONFIGMAP_URL = "https://kubernetes.default.svc/api/v1/namespaces/tiny-url/configmaps/tiny-url-links",
  K8S_TOKEN_FILE = "/var/run/secrets/kubernetes.io/serviceaccount/token",
} = process.env;
if (!TOKEN) throw new Error("TOKEN is required");

// Links live in a ConfigMap (code -> url). They are read once at startup and
// kept in memory; each new link is saved to the ConfigMap before it is returned.
async function configMap(options = {}) {
  const res = await fetch(CONFIGMAP_URL, {
    ...options,
    headers: {
      Authorization: `Bearer ${readFileSync(K8S_TOKEN_FILE, "utf8").trim()}`,
      "Content-Type": "application/merge-patch+json",
    },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Kubernetes API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

const urlByCode = new Map();
const codeByUrl = new Map();
function remember(code, url) {
  urlByCode.set(code, url);
  codeByUrl.set(url, code);
}

const sha = (s) => createHash("sha256").update(s).digest();
const authorized = (req) =>
  timingSafeEqual(sha(req.headers.authorization ?? ""), sha(`Bearer ${TOKEN}`));

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const newCode = () =>
  Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

// "123.123.123.123" -> "http://123.123.123.123/"; null if it is not a web address
function normalize(input) {
  const text = input.trim();
  if (!text) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

// The same URL always gets the same code.
async function save(url) {
  if (codeByUrl.has(url)) return codeByUrl.get(url);
  let code;
  do code = newCode();
  while (urlByCode.has(code));
  await configMap({ method: "PATCH", body: JSON.stringify({ data: { [code]: url } }) });
  remember(code, url);
  return code;
}

// One save at a time, so simultaneous posts of the same URL share a code.
let lastSave = Promise.resolve();
function shorten(url) {
  const result = lastSave.then(() => save(url));
  lastSave = result.catch(() => {});
  return result;
}

async function readBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 8192) return null;
  }
  return body;
}

async function handle(req, res) {
  const send = (status, text, headers = {}) =>
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...headers }).end(text + "\n");
  const path = req.url.split("?")[0];

  if (path === "/healthz") return send(200, "ok");

  if (req.method === "POST" && /^\/tiny\/?$/.test(path)) {
    if (!authorized(req)) return send(401, "unauthorized");
    const body = await readBody(req);
    if (body === null) return send(413, "url too long", { Connection: "close" });
    const url = normalize(body);
    return url ? send(201, `${BASE_URL}/${await shorten(url)}`) : send(400, "invalid url");
  }

  // Links created before codes were made longer have 8 letters.
  const code = /^\/tiny\/([a-z0-9]{10}|[a-z]{8})$/.exec(path)?.[1];
  if (code && ["GET", "HEAD"].includes(req.method)) {
    const url = urlByCode.get(code);
    if (url) return send(302, url, { Location: url });
  }
  send(404, "not found");
}

const server = http.createServer((req, res) =>
  handle(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) res.writeHead(500);
    res.end("could not save link\n");
  }),
);

process.on("SIGTERM", () => process.exit(0));

// If the links cannot be loaded this throws, and Kubernetes restarts the pod.
configMap().then(({ data }) => {
  for (const [code, url] of Object.entries(data ?? {})) remember(code, url);
  server.listen(PORT, () => console.log(`listening on ${PORT}, ${urlByCode.size} links`));
});
