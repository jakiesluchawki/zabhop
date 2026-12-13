import assert from "node:assert/strict";
import test from "node:test";
import { inspectHistory, recoveryDecision } from "./catalog-recovery.mjs";

const now = Date.parse("2026-12-13T00:00:00Z");
function sample(state, ageHours, conclusion = "success") {
  const updated = state === "verified";
  const step = (name, status) => ({ name, conclusion: status });
  const steps = [
    step("Catalog source issue: " + state, updated ? "skipped" : conclusion),
    step("Verify the public manifest and bundled iOS catalog", updated ? "success" : "skipped"),
    step("Commit changed catalog", updated ? "success" : "skipped")
  ];
  return {
    run: { id: ageHours, conclusion, run_attempt: 1, created_at: new Date(now - ageHours * 3_600_000).toISOString() },
    jobs: [{ name: "refresh", conclusion, steps }]
  };
}

const decide = async (issue, history, catalog = "zabka") => (await recoveryDecision({
  catalog, issue, now, runs: history.map(item => item.run),
  getJobs: async id => history.find(item => item.run.id === id).jobs
})).alert;

test("first temporary outage requires proof of a recent verified refresh, not just a green job", async () => {
  assert.equal(await decide("network", [sample("verified", 26)]), false);
  assert.equal(await decide("network", [sample("verified", 37)]), true);
  assert.equal(await decide("network", [sample("verified", 168)], "other"), false);
  assert.equal(await decide("network", [sample("verified", 193)], "other"), true);
  assert.equal(await decide("network", [sample("network", 24), sample("verified", 168)], "other"), true);
  assert.equal(await decide("network", [sample("network", 144), sample("verified", 168)], "other"), true);
  assert.equal(await decide("network", [sample("network", 2), sample("verified", 26)]), true);
  assert.equal(await decide("network", [sample("network", 1)]), true);
  assert.equal(await decide("network", []), true);
  const missingCommit = sample("verified", 1);
  missingCommit.jobs[0].steps.pop();
  assert.equal(await decide("network", [missingCommit]), true);
  const rerun = sample("verified", 1);
  rerun.run.run_attempt = 2;
  assert.equal(await decide("network", [rerun]), true);
});

test("new structural failures are immediate; identical incident classes remind every 48 h, never indefinitely defer", async () => {
  for (const issue of ["schema", "quality"]) {
    assert.equal(await decide(issue, [sample("verified", 2)]), true);
    const alert = age => sample(issue, age, "failure");
    assert.equal(await decide(issue, [alert(3)]), false);
    assert.equal(await decide(issue, [sample(issue, 3), alert(47)]), false);
    assert.equal(await decide(issue, [sample(issue, 3), alert(48)]), true);
    assert.equal(await decide(issue, [sample("verified", 1), alert(3)]), true);
    assert.equal(await decide("network", [alert(3)]), true);
    assert.equal(await decide(issue, [sample("other error", 2, "failure")]), true);
    assert.equal(await decide(issue, [sample(issue, 1, "cancelled")]), true);
  }
});

test("eight checks over four days keep retrying and only two of them raise an alert", async () => {
  const hours = [0, 3, 24, 27, 48, 51, 72, 75];
  const alerts = [];
  for (const [index, time] of hours.entries()) {
    const previous = hours.slice(0, index).reverse()
      .map(t => sample("schema", time - t, alerts.includes(t) ? "failure" : "success"));
    if (await decide("schema", previous)) alerts.push(time);
  }
  assert.deepEqual(alerts, [0, 48]);
});

test("the weekly backup skips a heavy download only after a recent verified import", async () => {
  const env = {
    GITHUB_EVENT_NAME: "schedule", GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: "9000",
    GITHUB_REPOSITORY: "owner/name", GITHUB_REF_NAME: "main", GH_TOKEN: "fake"
  };
  for (const [state, age, reuse] of [["verified", 26, true], ["verified", 144, false],
    ["network", 22, false], ["quality", 18, false]]) {
    const previous = sample(state, age);
    previous.run.created_at = new Date(Date.now() - age * 3_600_000).toISOString();
    const result = await inspectHistory("other", "backup-window", env, async url => {
      if (url.endsWith("/jobs")) return Response.json({ jobs: previous.jobs });
      assert.match(url, /workflows\/refresh-other-stores.yml\/runs/);
      return Response.json({ workflow_runs: [previous.run] });
    });
    assert.equal(result.reuse, reuse);
  }
  const reused = sample("unclassified", 144);
  reused.jobs[0].steps.push({ name: "Reuse verified weekly catalog", conclusion: "success" });
  assert.equal(await decide("network", [reused, sample("verified", 168)], "other"), false);
  assert.equal(await decide("network", [reused, sample("verified", 201)], "other"), true);
  assert.equal(await decide("network", [reused], "other"), true);
});

test("manual runs and pushes are strict, API failures cannot grant a grace period", async () => {
  const env = {
    GITHUB_EVENT_NAME: "schedule", GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: "9000",
    GITHUB_REPOSITORY: "owner/name", GITHUB_REF_NAME: "main", GH_TOKEN: "fake"
  };
  for (const overrides of [{ GITHUB_EVENT_NAME: "push" }, { GITHUB_EVENT_NAME: "workflow_dispatch" },
    { GH_TOKEN: "" }, { GITHUB_RUN_ATTEMPT: "2" }]) {
    assert.equal((await inspectHistory("zabka", "network", { ...env, ...overrides }, assert.fail)).alert, true);
  }
  await assert.rejects(inspectHistory("zabka", "network", env,
    async () => new Response(null, { status: 403 })), /HTTP 403/);
  const valid = sample("verified", 1);
  valid.run.created_at = new Date(Date.now() - 3_600_000).toISOString();
  const paths = [];
  const result = await inspectHistory("zabka", "network", env, async url => {
    paths.push(url);
    return Response.json(paths.length === 1 ? { workflow_runs: [{ id: 9000 }, valid.run] } : { jobs: valid.jobs });
  });
  assert.equal(result.alert, false);
  assert.match(paths[0], /workflows\/refresh-zabka-catalog.yml\/runs\?branch=main&per_page=10/);
  assert.match(paths[1], /runs\/1\/jobs$/);
  valid.run.event = "workflow_dispatch";
  const earlier = sample("schema", 3, "failure");
  earlier.run.created_at = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const afterRepair = await inspectHistory("zabka", "schema", env, async url => {
    if (url.endsWith("/1/jobs")) return Response.json({ jobs: valid.jobs });
    if (url.endsWith("/3/jobs")) return Response.json({ jobs: earlier.jobs });
    return Response.json({ workflow_runs: [valid.run, earlier.run] });
  });
  assert.equal(afterRepair.alert, true);
});
