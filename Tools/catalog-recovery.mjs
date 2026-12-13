import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const hour = 3_600_000;
const workflows = {
  zabka: { file: "refresh-zabka-catalog.yml", grace: 36 * hour },
  other: { file: "refresh-other-stores.yml", grace: 8 * 24 * hour }
};
const kinds = ["network", "schema", "quality"];
const marker = kind => "Catalog source issue: " + kind;
const verified = "Verify the public manifest and bundled iOS catalog";
const committed = "Commit changed catalog";

// A successful job may only have kept the previous catalog. Check the actual
// steps, including the final commit/no-op, before trusting a previous success.
export function classifyRun(run, jobs) {
  if (jobs.length !== 1 || jobs[0].name !== "refresh" || jobs[0].conclusion !== run.conclusion) return null;
  const steps = jobs[0].steps;
  const done = name => steps.some(step => step.name === name && step.conclusion === "success");
  if (run.conclusion === "success" && done(verified) && done(committed)) return "verified";
  if (run.conclusion === "success" && done("Reuse verified weekly catalog") && !done(committed)) return "reused";
  for (const kind of kinds) {
    const step = steps.find(step => step.name === marker(kind));
    if (step && step.conclusion === run.conclusion && !done(committed)) return kind;
  }
  return null;
}

export async function recoveryDecision({ catalog, issue, now, runs, getJobs }) {
  const strict = { alert: true, reason: "No confirmed recovery window" };
  if (!Object.hasOwn(workflows, catalog) || !kinds.includes(issue)) throw new Error("Unknown catalog issue");
  const grace = workflows[catalog].grace;
  let warning = false;
  for (const run of runs) {
    const age = now - Date.parse(run.created_at);
    if (!Number.isFinite(age) || age < 0 || age > Math.max(grace, 48 * hour)
      || !["failure", "success"].includes(run.conclusion) || run.run_attempt !== 1) return strict;
    const state = classifyRun(run, await getJobs(run.id));
    if (catalog === "other" && state === "reused") continue;
    if (state === "verified") {
      if (!warning && issue === "network" && age <= grace) {
        return { alert: false, reason: "First network interruption after verified run " + run.id };
      }
      return strict;
    }
    if (state !== issue) return strict;
    if (run.conclusion === "failure") {
      if (age >= 48 * hour) return strict;
      return { alert: false, reason: "Repeated issue already reported in run " + run.id };
    }
    // A warning is neither a fresh check nor an alarm. Walk back to its cause.
    warning = true;
  }
  return strict;
}

export async function inspectHistory(catalog, issue, env = process.env, request = fetch) {
  const { GITHUB_EVENT_NAME: event, GITHUB_RUN_ATTEMPT: attempt, GITHUB_RUN_ID: id,
    GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: branch, GH_TOKEN: token } = env;
  if (event !== "schedule" || attempt !== "1" || !id || !repo || !branch || !token) {
    return { alert: true, reason: "Strict mode outside an initial scheduled run" };
  }
  const deadline = AbortSignal.timeout(20_000);
  const read = async route => {
    const response = await request("https://api.github.com/repos/" + repo + "/actions/" + route, {
      headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + token },
      signal: deadline, redirect: "error"
    });
    if (!response.ok) throw new Error("Cannot verify run history: HTTP " + response.status);
    return response.json();
  };
  // A verified repair on main (manual or push) also closes a scheduled
  // incident. Never look past it and accidentally suppress a new failure.
  const params = new URLSearchParams({ branch, per_page: 10 });
  const history = await read("workflows/" + workflows[catalog].file + "/runs?" + params);
  const runs = history.workflow_runs.filter(run => String(run.id) !== id);
  const getJobs = async runId => (await read("runs/" + runId + "/jobs")).jobs;
  if (catalog === "other" && issue === "backup-window") {
    const last = runs[0];
    const age = Date.now() - Date.parse(last?.created_at);
    const reuse = last?.run_attempt === 1 && age >= 0 && age < 42 * hour
      && last.conclusion === "success" && classifyRun(last, await getJobs(last.id)) === "verified";
    return { reuse, runId: last?.id };
  }
  return recoveryDecision({ catalog, issue, now: Date.now(), runs, getJobs });
}

async function main(catalog, issue) {
  if (catalog === "other" && issue === "backup-window") {
    let result;
    try { result = await inspectHistory(catalog, issue); }
    catch {
      console.warn("::warning::Cannot confirm the previous refresh. Performing a full import.");
    }
    if (result?.reuse) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, "reuse=true\n");
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        "Current files checked. Weekly import already verified by run " + result.runId + "; no second download.\n");
    }
    return;
  }
  const { alert, reason } = await inspectHistory(catalog, issue);
  const message = catalog + " / " + issue + ": " + reason + ". Previous catalog retained; no refresh.";
  console.log((alert ? "::error::" : "::warning::") + message);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + "\n");
  if (alert) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(...process.argv.slice(2));
}
