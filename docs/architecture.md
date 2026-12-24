# Architecture

tiny-url is a single Node.js process that keeps all links in memory and saves them to a Kubernetes ConfigMap.

```mermaid
flowchart LR
  user([Client]) -->|HTTPS| ingress[ingress-nginx<br>ranno.cc/tiny]
  ingress --> service[Service<br>port 80]
  service --> pod[Pod: server.js<br>port 8080]
  pod -->|read at startup<br>patch on new link| links[(ConfigMap<br>tiny-url-links)]
  code[ConfigMap<br>tiny-url-app] -->|mounted as /app| pod
  secret[Secret<br>tiny-url] -->|TOKEN| pod
```

## Requests

| Request | Response |
| --- | --- |
| `POST /tiny` with a URL as the body | `201` and the short link |
| `GET /tiny/<code>` | `302` to the saved URL, or `404` |
| `GET /healthz` | `200`; used by the Kubernetes probes, not reachable through the Ingress |

`POST` can also return `400` (not a web address), `401` (missing or wrong token), `413` (URL over 8192 characters) or `500` (the link could not be saved).

### Creating a link

1. Check the `Authorization: Bearer <token>` header.
2. Normalize the URL: trim it, add `http://` if it has no scheme, and accept only `http` and `https`.
3. If the URL is already saved, return its existing code.
4. Otherwise pick 10 random lowercase letters and digits that are not in use, and patch the ConfigMap.
5. Add the link to memory and return it. A link is never returned before it is saved.

Saves run one at a time, so simultaneous posts of the same URL get the same code.

### Opening a link

The code is looked up in memory. Codes have 10 characters; 8-letter codes from older versions still work. The Kubernetes API is not involved, so existing links keep working if it is briefly unavailable.

## Startup

The app loads every link from the ConfigMap before it starts listening. If that fails it exits, and Kubernetes restarts it. It therefore never answers `404` just because its links were not loaded.

## Kubernetes objects

Everything is in the `tiny-url` namespace.

| Object | Purpose |
| --- | --- |
| Deployment `tiny-url` | Runs `server.js` on the stock `node:24-alpine` image |
| ConfigMap `tiny-url-app-<hash>` | Holds `server.js`. Kustomize changes the hash when the file changes, which rolls out a new pod |
| ConfigMap `tiny-url-links` | Holds the links, as code and URL pairs |
| Secret `tiny-url` | Holds the token for creating links. Created by hand and not in this repo |
| ServiceAccount, Role, RoleBinding `tiny-url` | Let the app read and patch `tiny-url-links` and nothing else |
| Service and Ingress `tiny-url` | Route `/tiny` to the pod |

`tiny-url-links` is declared in `k8s.yaml` without a `data` field. This is deliberate: it makes `kubectl apply` leave the saved links alone.

## Design choices and limits

- **ConfigMap instead of a database:** it costs nothing and needs no volume, but holds at most 1 MB, roughly 10,000 links of typical length. When it is full, new links fail with `500` and existing ones keep working.
- **One replica:** each pod has its own copy of the links in memory, so a second pod would not see links created by the first. For the same reason the old pod stops before the new one starts, which causes a short outage on each deploy.
- **Manual edits need a restart:** the ConfigMap is only read at startup.
- **Requests are rate limited:** anyone who guesses a code can open its link, so the Ingress allows about 10 requests per second (with short bursts) and 10 connections per IP, and answers `503` above that. If ingress-nginx does not see real client IPs, as behind a load balancer without PROXY protocol, all visitors share one limit. That is acceptable for private use, but one busy client can then block the others.
- **A token is required to create links:** an open shortener would let anyone hide spam or phishing links behind the domain.

## Configuration

Environment variables read by `server.js`:

| Variable | Default |
| --- | --- |
| `TOKEN` | None; the app does not start without it |
| `BASE_URL` | `https://ranno.cc/tiny` |
| `PORT` | `8080` |
| `CONFIGMAP_URL` | The `tiny-url-links` ConfigMap on the in-cluster Kubernetes API |
| `K8S_TOKEN_FILE` | The pod's service account token |

The Deployment also sets `NODE_EXTRA_CA_CERTS`, which makes Node.js trust the Kubernetes API certificate.
