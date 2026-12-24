# tiny-url

A small self-hosted URL shortener for Kubernetes. Post a URL, get back a short link:

```
123.123.123.123  ->  https://ranno.cc/tiny/k7jeln2ecr
```

It is one Node.js file with no dependencies, runs on the stock `node:24-alpine` image (nothing to build), and stores links in a ConfigMap (no database or volume).

## Deploy

You need a cluster with ingress-nginx and a domain that already serves HTTPS through it.

1. Replace `ranno.cc` with your domain in `server.js` (`BASE_URL`) and `k8s.yaml` (the Ingress host).
2. Create the namespace and a secret token, which is required to create links:

   ```sh
   kubectl create namespace tiny-url
   kubectl create secret generic tiny-url -n tiny-url --from-literal=token="$(openssl rand -hex 24)"
   ```

3. Deploy. Run this again after any change:

   ```sh
   kubectl apply -k .
   ```

The Ingress has no `tls` section because it relies on the certificate another Ingress already provides for the same host. If you don't have one, add a `tls` section.

## Use

```sh
TOKEN=$(kubectl get secret tiny-url -n tiny-url -o jsonpath='{.data.token}' | base64 -d)
curl -H "Authorization: Bearer $TOKEN" --data-raw "https://example.com/some/long/path" https://ranno.cc/tiny
```

- Opening a short link needs no token.
- Codes are 10 random lowercase letters and digits. Older 8-letter codes keep working. The same URL always gets the same code.
- Requests are limited to about 10 per second (`limit-rps` in `k8s.yaml`). All visitors share this limit unless ingress-nginx sees real client IPs.
- `http://` is added if the URL has no scheme. Only `http` and `https` URLs are accepted.

## Links

List or back up all links:

```sh
kubectl get configmap tiny-url-links -n tiny-url -o yaml
```

- A ConfigMap holds up to 1 MB, roughly 10,000 links of typical length.
- Links are read at startup, so restart the app after editing them by hand: `kubectl rollout restart deploy/tiny-url -n tiny-url`
- `kubectl delete -k .` deletes the links too.
- Keep `replicas: 1`, because each pod keeps its own copy of the links in memory.

## Test

With Node.js 24 installed, run this in the project folder:

```sh
npm test
```

The tests start the app against a fake Kubernetes API, so they need no cluster, token or `npm install`. The run also measures code coverage of `server.js` and fails if it is below 95%.

## Documentation

- [Architecture](docs/architecture.md): how the app and its Kubernetes objects work
- [Testing](docs/testing.md): running the tests and validating coverage

## License

[MIT](LICENSE)
