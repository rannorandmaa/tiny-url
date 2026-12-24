# Testing

## Run the tests

You need Node.js 24 or later. There is nothing to install.

```sh
npm test
```

This runs every test in `server.test.js`, measures the coverage of `server.js`, and takes a few seconds.

To run only some tests, without the coverage check:

```sh
node --test --test-name-pattern="restart"
```

## Validate coverage

`npm test` requires at least 95% coverage of lines, branches and functions, each counted separately. The limits are the `--test-coverage-*` options in `package.json`.

**It passed** if the command exits with code 0. The report at the end shows the numbers:

```
file      | line % | branch % | funcs % | uncovered lines
server.js | 100.00 |   100.00 |  100.00 |
```

**It failed** if you see a message like this. The exit code is then 1, even if every test passed:

```
Error: 57.50% line coverage does not meet threshold of 95%.
```

To check the exit code yourself, run this right after `npm test`:

```sh
echo $?              # bash
echo $LASTEXITCODE   # PowerShell
```

### If coverage is too low

1. Find the line numbers under `uncovered lines` in the report.
2. Add a test that makes the app run those lines.
3. Run `npm test` again.

Do not lower the limits to make the run pass. If code cannot be reached by any request, consider removing it.

## How the tests work

Each test starts the real `server.js` as a separate process, next to a fake Kubernetes API that keeps the links in memory. The test then sends HTTP requests to the app and checks the responses and what was saved.

- No cluster or real token is involved.
- The app is stopped by a message that triggers its `SIGTERM` handler. Killing it on Windows would lose its coverage data.

The tests do not cover `k8s.yaml`. To validate it against your cluster without changing anything:

```sh
kubectl apply -k . --dry-run=server
```

## Add a test

```js
test("describes the expected behavior", async (t) => {
  const k8s = await fakeKubernetes(t, { abcdefgh: "https://example.com/" }); // links that already exist
  const app = await startApp(t, k8s);

  const res = await app.post("example.org");

  assert.equal(res.status, 201);
  assert.equal(k8s.data[codeOf(res)], "http://example.org/");
});
```

Set `k8s.fail = true` to make the fake API return errors. The app and the fake API are stopped automatically when the test ends.
