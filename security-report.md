# Security assessment — ranno.cc/tiny (tiny-url)

Date: 2026-12-24 · Method: full source audit (`server.js`, `k8s.yaml`, git history) + ~7,000 live requests over HTTP/1.1 and HTTP/2 (routing probes, timing analysis, enumeration sampler, smuggling probes, secret-leak check).

## Status after fixes (2026-12-24)

Sections 1-3 and the TL;DR describe the app as it was assessed, before these fixes. Commit `dcc5a92` is deployed and changes the following:

- **Finding 1, rate limiting: fixed, with a caveat.** The Ingress now allows about 10 requests per second and 10 connections. In a live burst of 200 requests, 113 were rejected with 503. ingress-nginx does not see real client IPs on this cluster, so all visitors share one limit: guessing is throttled overall, but one busy client can block the others. Accepted for private use.
- **Finding 2, code entropy: fixed for new links.** New codes are 10 characters from `a-z0-9` (36^10, ~51.7 bits). Existing 8-letter codes still work and keep their ~37.6 bits. Codes still never expire and there is still no revoke API.
- **Findings 3-8: unchanged**, including the missing HSTS header.

At 10 req/s, finding any one of 100 new codes would take over 100,000 years on average.

## TL;DR

- **The token is not breakable.** 48 hex chars (192 bits if generated as the README says), compared as SHA-256 digests with `timingSafeEqual` — no timing or length oracle (verified empirically). Brute force is ~10^17 years even with zero rate limiting.
- **Reading a link never needed the token anyway** — `GET /tiny/<code>` is open by design. The only secret is the 8-letter code (26^8 ≈ 2.09×10^11, ~37.6 bits).
- **Nothing rate-limits code guessing.** Measured 313–345 req/s sustained from one client, no 429s, no ingress limit annotations. An attacker can *harvest* live codes over days–weeks (VPS fleet), but finding the code of one *specific* URL means scanning the whole space (months). 6,840 random probes → 0 hits, so the store is small today.
- **No injection, no smuggling, no traversal, no leaked secrets** in app, ingress, TLS, or git history. The k8s posture (RBAC, pod securityContext) is genuinely good.
- Real gaps: no rate limiting, permanent non-revocable codes, ConfigMap-full DoS (token-gated), no HSTS.

## 1. Token security (the "hack it" question)

| Test | Result |
| --- | --- |
| POST /tiny, no auth | 401 `unauthorized` — check happens **before** body read, so unauthenticated clients can't force buffering or k8s writes |
| POST wrong/empty/Basic tokens | 401, identical response, no oracle |
| Timing: `Bearer`+10 chars vs `Bearer`+4000 chars, 25 samples each | medians 122.4 ms vs 120.4 ms (noise ±13 ms) — **flat**; SHA-256-then-compare is correct |
| Length oracle | none — both sides hashed to 32 bytes before `timingSafeEqual` |
| Brute force at observed ~300 rps | 2^192 / 300 ≈ 10^17 years (even 32-bit token ≈ 5 months; only a *tiny* token would be at risk) |
| Token in git history | clean — root commit tree = `.gitignore`, `k8s.yaml`, `kustomization.yaml`, `server.js`; `token-post.txt` gitignored, never committed; docs contain no token |
| Token leak surface | k8s Secret (good), pod env (standard), laptop `token-post.txt` + shell history (the usual weak point). Rotation = edit secret + `kubectl rollout restart` (no overlap mechanism) |

**Verdict: token creation-side is solid.**

## 2. Getting URLs *without* the token

`GET /tiny/<code>` needs no auth — codes are the only secret:

- Space: 26^8 = 208,827,064,576 (~37.6 bits), CSPRNG-generated (`randomInt`), collision-checked.
- Oracle: 302 (body = target URL) vs 404 — noiseless, and **unthrottled** (313–345 rps sustained, single client, zero 429s; ingress-nginx defaults + no `limit-*` annotations).
- Expected probes to find *any* one of N live codes ≈ 26^8/N:

| N links | @300 rps (1 laptop) | @5,000 rps (VPS) |
| --- | --- | --- |
| 100 | ~81 days | ~4.8 days |
| 1,000 | ~8 days | ~12 h |
| 10,000 | ~19 h | ~1.2 h |

- Finding the code of one *specific* URL = full 26^8 scan: ~242 days even at 10k rps.
- Sampler: 6,840 random codes → 0 hits (store small — consistent with a fresh deploy).
- Compounding factors: codes are **stable per URL** (dedup), **never expire**, and there is **no revoke/delete API** — a code that leaks once (Referer to destination, chat logs, browser history, screenshots) stays readable forever until you hand-edit the ConfigMap and restart.

**Verdict: no shortcut exists (no listing endpoint, no oracle without a code), but sustained harvesting is realistic as the link count grows, and any leaked code is permanent.**

## 3. Injection / routing / protocol probes (all clean)

- Uppercase, 7/9-char, percent-encoded (`%61…`), trailing-slash, `//tiny/…`, `/tiny/../secret`, `/TINY/…` → all 404; regex + `Map.get` leaves no injection surface.
- URL normalization: only `http`/`https` schemes; WHATWG URL strips CR/LF/tabs → no `Location` header injection; `javascript:`/`data:` rejected; absolute-form request targets just 404.
- Request smuggling: nginx rejects CL+TE combo (400), h2 Content-Length mismatch (400), CRLF inside h2 header values (400); TE:chunked+CL via h2 forwarded and answered correctly; 10 follow-up requests showed no upstream-connection poisoning.
- Error handling: generic `could not save link`, no stack traces, k8s API errors stay in pod logs.
- `/healthz` not reachable through the ingress (only `/tiny` prefix routes to the pod).
- TLS 1.3, Let's Encrypt, `force-ssl-redirect` (308 on :80), h2 negotiated. K8s API not exposed externally.
- Body cap 8 KB → 413 (and auth runs first, so unauthenticated clients never reach it).

## 4. Findings & recommendations

| # | Severity | Status | Finding | Fix |
|---|---|---|---|---|
| 1 | Medium | Fixed (shared limit) | **No rate limiting** on the 302/404 oracle (or anywhere) → code harvesting + connection DoS | ingress annotations (below); optionally CrowdSec/fail2ban on ingress logs. Note per-IP limits don't stop distributed guessing — they raise cost |
| 2 | Medium | Partly fixed: new codes longer; no revocation or expiry | **Code entropy 37.6 bits, lowercase-only, permanent, no revocation** | generate 10–12 chars or base62 (62^10 ≈ 59.5 bits); widen lookup regex to `[a-z0-9]{8,12}` (old links keep working); consider token-gated DELETE or TTL |
| 3 | Low-Med | Open (by design) | **Open redirect / phishing on ranno.cc** (token-gated, by design) — a leaked token = permanent phishing host on a trusted domain | accept, or add optional per-link allowlist; keep `token-post.txt` off sync/backups |
| 4 | Low | Open | **ConfigMap exhaustion DoS** (token-gated): ~1 MB / ~10k links; when full every new link 500s until manual cleanup; saves serialize through one k8s PATCH each | alert at ~80% ConfigMap size; plan for a real store if it grows |
| 5 | Low | Informational | **Dedup membership oracle with token**: existing URL → instant response, new URL → slow PATCH (plus stable codes) | informational |
| 6 | Info | Open | **No HSTS** | add `Strict-Transport-Security` via annotation/snippet |
| 7 | Info | Accepted | **Availability**: 1 replica + Recreate strategy = short outage per deploy; manual ConfigMap edits need restart; single token, no rotation overlap | documented tradeoffs; accept or move to a DB |
| 8 | Info | Accepted | No click audit beyond ingress access logs | fine for now |

### Applied k8s.yaml change (finding 1)

```yaml
nginx.ingress.kubernetes.io/limit-rps: "10"
nginx.ingress.kubernetes.io/limit-connections: "10"
```

To make the limit apply per client, pass real client IPs to ingress-nginx, for example with PROXY protocol on both the load balancer and the controller.

### Applied server.js change (finding 2)

```js
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const newCode = () =>
  Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
// lookup: new 10-character codes, plus the older 8-letter ones
const code = /^\/tiny\/([a-z0-9]{10}|[a-z]{8})$/.exec(path)?.[1];
```

An earlier version of this report suggested `randomInt(62)` with this 36-character alphabet, which would have produced codes that were too short. The applied code does not have that problem.

### Suggested change, not applied (finding 6)

This needs snippet annotations to be allowed in ingress-nginx, and the header affects all of `ranno.cc`, not only `/tiny`.

```yaml
nginx.ingress.kubernetes.io/configuration-snippet: |
  add_header Strict-Transport-Security "max-age=31536000" always;
```

## 5. What's genuinely good

- SHA-256 + `timingSafeEqual` token comparison (textbook correct, no length crash since both sides are fixed-size digests)
- Auth checked before body read; 8 KB body cap; serialized saves; CSPRNG codes with collision check
- Tight routing regexes + Map lookups; http/https-only normalization
- Minimal RBAC (get/patch on one ConfigMap); nonroot, readOnlyRootFilesystem, drop ALL caps, seccomp RuntimeDefault
- Startup fail-fast (crash if links can't load → never serves false 404s); `AbortSignal.timeout(5000)` on k8s calls
- Git history clean of secrets; `.gitignore` covers `token-post.txt`
- Tests with 95%+ coverage against a fake k8s API

## Not tested (needs the token)

Authenticated phase, available on request: live create→resolve demo, 413 boundary, dedup/timing oracle, open-redirect behavior, ConfigMap-full failure mode.
