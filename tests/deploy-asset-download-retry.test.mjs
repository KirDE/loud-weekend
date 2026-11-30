import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const commit = "a".repeat(40);
const assets = ["activate-release", "install-release.sh", "upgrade-deployment-assets"];

function run(t, { mainSha = commit, mainCodes = "0", assetCodes = "0" } = {}) {
  const temp = mkdtempSync(join(tmpdir(), "deploy-asset-download-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  mkdirSync(join(temp, "bin"));
  mkdirSync(join(temp, "installed"));
  const marker = join(temp, "installed", "DEPLOYMENT_ASSETS_COMMIT");
  writeFileSync(marker, "previous\n");
  const script = readFileSync("scripts/deploy/upgrade-deployment-assets", "utf8")
    .replace('destination="/usr/local/libexec/festival-radar"', 'destination="$FIXTURE/installed"')
    .replace("/run/festival-radar-activation.lock", '"$FIXTURE/activation.lock"');
  writeFileSync(join(temp, "updater"), script);
  function mock(name, body) {
    writeFileSync(join(temp, "bin", name), "#!/bin/bash\nset -eu\n" + body + "\n", { mode: 0o755 });
  }
  mock(
    "curl",
    String.raw`while (( $# )); do
       case "$1" in
         https://*) url="$1"; shift ;;
         --output) output="$2"; shift 2 ;;
         --proto|--max-time) shift 2 ;;
         --tlsv1.2|--fail|--silent|--show-error) shift ;;
         *) printf 'unexpected curl argument: %s\n' "$1" >&2; exit 99 ;;
       esac
     done
     name="\${url##*/}"
     sequence=0
     case "$name" in
       main) sequence="$MAIN_CODES" ;;
       upgrade-deployment-assets) sequence="$ASSET_CODES" ;;
     esac
     printf '%s\n' "$url" >> "$FIXTURE/calls"
     count=$(grep -Fxc "$url" "$FIXTURE/calls")
     read -ra codes <<< "$sequence"
     rc=\${codes[count-1]:-\${codes[-1]}}
     if (( rc != 0 )); then
       printf 'incomplete download' > "$output"
       exit "$rc"
     fi
     if [[ "$name" == main ]]; then
       printf '{"sha":"%s"}\n' "$MAIN_SHA" > "$output"
     else
       printf '#!/bin/bash\n# %s\n' "$name" > "$output"
     fi`.replaceAll("\\" + "$", "$"),
  );
  mock("sleep", 'printf "%s\\n" "$1" >> "$FIXTURE/delays"');
  mock(
    "install",
    String.raw`args=()
     while (( $# )); do
       case "$1" in
         -o|-g) shift 2 ;;
         *) args+=("$1"); shift ;;
       esac
     done
     exec /usr/bin/install "\${args[@]}"`.replaceAll("\\" + "$", "$"),
  );
  const result = spawnSync("bash", [join(temp, "updater"), commit], {
    encoding: "utf8",
    timeout: 5000,
    env: {
      ...process.env,
      PATH: join(temp, "bin") + ":" + process.env.PATH,
      FIXTURE: temp,
      SUDO_USER: "festival-radar-deploy",
      MAIN_SHA: mainSha,
      MAIN_CODES: mainCodes,
      ASSET_CODES: assetCodes,
    },
  });
  assert.ifError(result.error);
  const lines = (file) =>
    existsSync(join(temp, file)) ? readFileSync(join(temp, file), "utf8").trim().split("\n") : [];
  return {
    result,
    calls: lines("calls"),
    delays: lines("delays"),
    marker: readFileSync(marker, "utf8").trim(),
    installed: assets.filter((asset) => existsSync(join(temp, "installed", asset))),
  };
}

const main = "https://api.github.com/repos/KirDE/loud-weekend/commits/main";
const assetUrl = (asset) =>
  `https://raw.githubusercontent.com/KirDE/loud-weekend/${commit}/scripts/deploy/${asset}`;

test("retries curl 56 on both GitHub download paths and installs only complete assets", (t) => {
  const outcome = run(t, { mainCodes: "56 0", assetCodes: "56 0" });
  assert.equal(outcome.result.status, 0, outcome.result.stderr);
  assert.deepEqual(outcome.calls, [main, main, ...assets.map(assetUrl), assetUrl(assets[2])]);
  assert.deepEqual(outcome.delays, ["1", "1"]);
  assert.deepEqual(outcome.installed, assets);
  assert.equal(outcome.marker, commit);
});

test("persistent curl 56 stops at the retry limit without replacing any assets", (t) => {
  const outcome = run(t, { assetCodes: "56" });
  assert.equal(outcome.result.status, 6, outcome.result.stderr);
  assert.match(outcome.result.stderr, /exhausted retries after curl exit 56/);
  assert.deepEqual(outcome.calls, [
    main,
    ...assets.map(assetUrl),
    assetUrl(assets[2]),
    assetUrl(assets[2]),
  ]);
  assert.deepEqual(outcome.delays, ["1", "2"]);
  assert.deepEqual(outcome.installed, []);
  assert.equal(outcome.marker, "previous");
});

test("a permanent HTTP or TLS failure is not retried", (t) => {
  for (const code of [22, 60]) {
    const outcome = run(t, { assetCodes: String(code) });
    assert.equal(outcome.result.status, code, outcome.result.stderr);
    assert.deepEqual(outcome.calls, [main, ...assets.map(assetUrl)]);
    assert.deepEqual(outcome.delays, []);
    assert.deepEqual(outcome.installed, []);
    assert.equal(outcome.marker, "previous");
  }
});

test("a retried main lookup still rejects a different head before asset downloads", (t) => {
  const outcome = run(t, { mainSha: "b".repeat(40), mainCodes: "56 0" });
  assert.equal(outcome.result.status, 4, outcome.result.stderr);
  assert.match(outcome.result.stderr, /commit is not the current main head/);
  assert.deepEqual(outcome.calls, [main, main]);
  assert.deepEqual(outcome.installed, []);
  assert.equal(outcome.marker, "previous");
});

test("the workflow retries only the pre-install exit from the legacy updater", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "deploy-asset-bootstrap-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const workflow = readFileSync(".github/workflows/deploy.yml", "utf8");
  const upgradeStep = workflow.match(
    /      - name: Upgrade deployment assets\n        run: \|\n((?: {10}[^\n]*\n)+)/,
  )[1];
  const ssh = join(temp, "ssh");
  writeFileSync(
    ssh,
    String.raw`#!/bin/bash
set -eu
printf '%s\n' "$*" >> "$CALLS"
if [[ $(wc -l < "$CALLS") == 1 ]]; then exit "$FIRST_STATUS"; fi
exit "$SECOND_STATUS"
`,
    { mode: 0o755 },
  );
  for (const [first, second, expected, calls] of [
    [56, 0, 0, 2],
    [56, 56, 56, 2],
    [6, 0, 6, 1],
    [4, 0, 4, 1],
    [255, 0, 255, 1],
  ]) {
    const log = join(temp, "calls");
    writeFileSync(log, "");
    const result = spawnSync(
      "bash",
      ["-e", "-o", "pipefail", "-c", "sleep() { :; }\n" + upgradeStep],
      {
        encoding: "utf8",
        timeout: 5000,
        env: {
          ...process.env,
          PATH: temp + ":" + process.env.PATH,
          GITHUB_SHA: commit,
          CALLS: log,
          FIRST_STATUS: String(first),
          SECOND_STATUS: String(second),
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr);
    const command =
      "production sudo -n /usr/local/libexec/festival-radar/upgrade-deployment-assets";
    assert.deepEqual(
      readFileSync(log, "utf8").trim().split("\n"),
      Array(calls).fill(command + " " + commit),
    );
  }
});
