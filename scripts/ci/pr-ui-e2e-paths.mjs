// Decides whether a pull request touches UI / Playwright E2E paths that should
// run the mocked browser suite on PRs. Keep UI_E2E_PATHS in step with the
// e2e-mocked job in .github/workflows/ci.yml.
import {appendFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export const UI_E2E_PATHS = [
  'apps/web-console/**',
  'e2e/**',
  'playwright.config.ts',
  'scripts/e2e-run.mjs',
  'scripts/e2e-suite.mjs',
  'scripts/e2e-lifecycle.mjs',
];

export function globToRegExp(glob) {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') { source += '.*'; i += 1; }
    else if (ch === '*') source += '[^/]*';
    else source += ch.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

const MATCHERS = UI_E2E_PATHS.map(globToRegExp);

export function touchesUiE2ePaths(files) {
  return files.some(file => MATCHERS.some(re => re.test(file)));
}

function changedFiles() {
  const r = spawnSync('git', ['diff', '--name-only', '-z', 'HEAD^1', 'HEAD'], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
  if (r.status !== 0) throw new Error(`git diff failed: ${r.stderr}`);
  return r.stdout.split('\0').filter(Boolean);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = changedFiles();
  const ui = touchesUiE2ePaths(files);
  console.log(`[pr-ui-e2e-paths] ${files.length} changed files; ui=${ui}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `ui=${ui}\n`);
}
