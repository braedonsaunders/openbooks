// source-pin-contract: production deploy workflow policy (deploy-production.yml, publish-container.yml, deploy/swarm-release.sh, deploy/ha): tag-only trigger, attested digest, no cluster credentials, bootstrap first, proven version
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

/**
 * Production deploy contract. A release must come from an attested release tag,
 * carry one exact digest for bootstrap, web and worker, need no cluster
 * credentials, and prove the new version serves before the job goes green. Each
 * assertion pins a property whose loss would deploy silently wrong.
 */
const deployWorkflow = readFileSync(
  new URL("../.github/workflows/deploy-production.yml", import.meta.url),
  "utf8",
);
const publishWorkflow = readFileSync(
  new URL("../.github/workflows/publish-container.yml", import.meta.url),
  "utf8",
);

function occurrenceCount(source, value) {
  return source.split(value).length - 1;
}

function namedStep(source, name) {
  const marker = `      - name: ${name}\n`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `workflow must contain the ${name} step`);
  const next = source.indexOf("\n      - ", start + marker.length);
  return source.slice(start, next === -1 ? source.length : next);
}

test("a release tag deploys its own attested digest and nothing else deploys", () => {
  const deployJob = publishWorkflow.slice(publishWorkflow.indexOf("\n  deploy:\n"));
  assert.notEqual(deployJob.length, 0, "publish-container must define the deploy job");
  assert.match(deployJob, /needs: publish/, "deploy must wait for the attested publish");
  assert.match(
    deployJob,
    /if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)/,
    "only pushed release tags deploy; manual edge publishes must not",
  );
  assert.match(
    deployJob,
    /uses: \.\/\.github\/workflows\/deploy-production\.yml/,
    "the tag path and the manual path must share one deploy implementation",
  );
  assert.match(
    deployJob,
    /digest: \$\{\{ needs\.publish\.outputs\.digest \}\}/,
    "the deployed digest must be the merged, scanned, attested one",
  );
  assert.match(
    deployJob,
    /expected_version: \$\{\{ github\.ref_name \}\}/,
    "the health check must expect the tag being released",
  );
  assert.match(deployJob, /secrets: inherit/);
});

test("the deploy holds no cluster credentials and runs one at a time under the production environment", () => {
  assert.match(
    deployWorkflow,
    /runs-on: ubuntu-latest/,
    "the cluster pulls; nothing reaches into it",
  );
  assert.doesNotMatch(
    deployWorkflow,
    /self-hosted|ssh|KUBECONFIG|secrets\.(?!GITHUB_TOKEN)/,
    "a release needs no credential beyond the registry token of this run",
  );
  assert.match(
    deployWorkflow,
    /environment:\n\s+name: production/,
    "the tag policy lives on the production environment",
  );
  assert.match(
    deployWorkflow,
    /concurrency:\n\s+group: production-deploy\n\s+cancel-in-progress: false/,
    "releases serialize; a later tag must never cancel one mid-flight",
  );
  assert.match(
    deployWorkflow,
    /permissions:\n\s+contents: read\n\s+packages: write\n/,
    "the deploy job writes the release package and nothing else",
  );
  assert.doesNotMatch(deployWorkflow, /pull_request/, "fork-triggered events must never release");
});

test("inputs are validated before anything is published", () => {
  const validate = namedStep(deployWorkflow, "Validate release inputs");
  assert.match(validate, /\^sha256:\[0-9a-f\]\{64\}\$/, "only an immutable digest may be released");
  assert.match(
    validate,
    /\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/,
    "the expected version must be a release version",
  );
  const validateAt = deployWorkflow.indexOf("- name: Validate release inputs");
  const releaseAt = deployWorkflow.indexOf("- name: Publish the release");
  assert.ok(
    validateAt > -1 && releaseAt > -1 && validateAt < releaseAt,
    "validation precedes the release",
  );
});

test("one attested digest reaches bootstrap, web and worker", () => {
  const verify = namedStep(deployWorkflow, "Verify the digest's provenance");
  assert.match(verify, /gh attestation verify "oci:\/\/\$IMAGE_NAME@\$DIGEST"/);
  const release = namedStep(
    deployWorkflow,
    "Publish the release (bootstrap, web and worker share one digest)",
  );
  assert.ok(
    deployWorkflow.indexOf("gh attestation verify") < deployWorkflow.indexOf("flux push artifact"),
    "provenance is proven before the release is published",
  );
  assert.match(
    release,
    /for overlay in bootstrap runtime/,
    "both overlays are rendered and checked",
  );
  assert.match(release, /still carries the placeholder image/);
  assert.match(
    release,
    /flux push artifact "oci:\/\/\$IMAGE_NAME-deploy:\$\{EXPECTED_VERSION#v\}"/,
  );
  const image = readFileSync(
    new URL("../deploy/ha/image/kustomization.yaml", import.meta.url),
    "utf8",
  );
  const zero = `sha256:${"0".repeat(64)}`;
  assert.equal(
    occurrenceCount(image, "newName: example.invalid/openbooks"),
    1,
    "the workflow replaces this line",
  );
  assert.equal(occurrenceCount(image, `digest: ${zero}`), 1, "the workflow replaces this line");
});

test("the job only goes green once production serves the expected version", () => {
  const wait = namedStep(deployWorkflow, "Wait for the new version to serve");
  assert.match(wait, /\.version \/\/ empty/, "the health payload's version is the proof");
  assert.match(wait, /\[ "\$version" = "\$EXPECTED_VERSION" \]/, "a stale version must not pass");
  assert.match(wait, /\[ "\$status" = "ok" \]/, "an unhealthy service must not pass");
  assert.match(wait, /exit 1/, "a timeout fails the job instead of reporting success");
  assert.match(
    wait,
    /pre-release dump/,
    "a failed release must point the operator at the rollback dump",
  );
  const releaseAt = deployWorkflow.indexOf("- name: Publish the release");
  const waitAt = deployWorkflow.indexOf("- name: Wait for the new version to serve");
  assert.ok(releaseAt < waitAt, "verification follows the release");
  assert.match(wait, /include=worker/, "a live web process cannot hide a stopped worker");
  assert.match(
    wait,
    /\[ "\$ready_samples" -ge 5 \]/,
    "readiness must outlast the previous heartbeat expiry",
  );
  assert.match(
    wait,
    /else\n\s+ready_samples=0/,
    "a refusal resets the consecutive readiness evidence",
  );
});

test("image repinning handles independent worker recovery and refuses a concurrent configuration write", () => {
  const source = readFileSync(new URL("../deploy/swarm-release.sh", import.meta.url), "utf8");
  const functionBody = /^repoint_images\(\) \{\n[\s\S]*?^\}/m.exec(source)?.[0];
  assert.ok(functionBody, "the release must expose its image repinning operation");
  const directory = mkdtempSync(join(tmpdir(), "openbooks-release-pins-"));
  const first = `sha256:${"a".repeat(64)}`,
    second = `sha256:${"b".repeat(64)}`,
    next = `sha256:${"c".repeat(64)}`;
  try {
    for (const pins of [
      [first, first],
      [first, second],
    ]) {
      writeFileSync(
        join(directory, "composeFile.yml"),
        pins.map((pin) => `image: ghcr.io/openbooks@${pin}`).join("\n"),
      );
      const fixture = `${functionBody}\nBK="$1"; APP=openbooks; BASELINE_COMPOSE=c25hcHNob3Q=; NEW="$2"; dokploy_sql() { printf '%s\\n' "$1" >&2; printf '%s\\n' "$3"; }; repoint_images`;
      for (const affected of ["1", "0"]) {
        const script = fixture.replace('"$3"', JSON.stringify(affected));
        const result = spawnSync("bash", ["-c", script, "pins", directory, next], {
          encoding: "utf8",
        });
        assert.equal(result.status, affected === "1" ? 0 : 1, result.stderr);
        for (const pin of new Set(pins))
          assert.ok(result.stderr.includes(pin), "every previous image is replaced");
        assert.ok(result.stderr.includes(next));
        assert.match(result.stderr, /BASE64|base64/);
        if (affected === "0")
          assert.match(result.stderr, /configuration changed.*review the current pins and retry/);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the manual entry point carries the same contract as the tag path", () => {
  assert.match(
    deployWorkflow,
    /workflow_call:\n\s+inputs:\n\s+digest:/,
    "publish-container calls this workflow",
  );
  assert.match(
    deployWorkflow,
    /workflow_dispatch:\n\s+inputs:\n\s+digest:/,
    "operators can re-deploy or roll back to an attested digest",
  );
  assert.equal(
    occurrenceCount(
      deployWorkflow,
      "description: Attested image digest to release (sha256:<64 hex>)",
    ),
    2,
  );
  assert.equal(
    occurrenceCount(deployWorkflow, "expected_version:"),
    2,
    "both entry points require the version the health check must see",
  );
});
