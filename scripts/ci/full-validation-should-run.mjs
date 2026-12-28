import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function shouldRunFullValidation({ eventName, sha, runs = [], hasGreenReleaseGate }) {
  if (eventName !== 'schedule') {
    return { should_run: true, reason: `event_${eventName || 'unknown'}` };
  }
  if (!sha) {
    return { should_run: true, reason: 'missing_sha' };
  }
  const green = runs.find(
    (run) =>
      run &&
      run.head_sha === sha &&
      run.status === 'completed' &&
      run.conclusion === 'success' &&
      (hasGreenReleaseGate ? hasGreenReleaseGate(run) : run.event !== 'schedule' || run.release_gate_ran === true),
  );
  if (green) {
    return { should_run: false, reason: 'already_green_for_sha', matched_run_id: String(green.id ?? '') };
  }
  return { should_run: true, reason: 'no_green_run_for_sha' };
}

async function fetchJson(url, token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'ppeng-full-validation-decide',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${url}`);
  return res.json();
}

export async function decideFromGitHub({
  eventName = process.env.GITHUB_EVENT_NAME ?? '',
  sha = process.env.GITHUB_SHA ?? '',
  repository = process.env.GITHUB_REPOSITORY ?? '',
  token = process.env.GITHUB_TOKEN ?? '',
  fetchImpl = fetchJson,
} = {}) {
  if (eventName !== 'schedule') {
    return shouldRunFullValidation({ eventName, sha });
  }
  if (!repository || !sha) {
    return { should_run: true, reason: 'missing_github_context' };
  }
  try {
    const runsUrl = `https://api.github.com/repos/${repository}/actions/workflows/full-validation.yml/runs?head_sha=${encodeURIComponent(sha)}&status=completed&per_page=20`;
    const data = await fetchImpl(runsUrl, token);
    const candidates = (data?.workflow_runs ?? []).filter(
      (run) => run.head_sha === sha && run.status === 'completed' && run.conclusion === 'success',
    );
    const enriched = [];
    for (const run of candidates) {
      if (run.event === 'push' || run.event === 'workflow_dispatch') {
        enriched.push({ ...run, release_gate_ran: true });
        continue;
      }
      const jobsUrl = `https://api.github.com/repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`;
      const jobsData = await fetchImpl(jobsUrl, token);
      const ranGate = (jobsData?.jobs ?? []).some(
        (job) => typeof job.name === 'string' && job.name.includes('Release gate') && job.conclusion === 'success',
      );
      enriched.push({ ...run, release_gate_ran: ranGate });
    }
    return shouldRunFullValidation({ eventName, sha, runs: enriched });
  } catch (err) {
    return { should_run: true, reason: `api_fallback:${err instanceof Error ? err.message : String(err)}` };
  }
}

async function main() {
  const decision = await decideFromGitHub();
  const lines = [`should_run=${decision.should_run}`, `reason=${decision.reason}`];
  if (decision.matched_run_id) lines.push(`matched_run_id=${decision.matched_run_id}`);
  const output = lines.join('\n') + '\n';
  process.stdout.write(output);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
