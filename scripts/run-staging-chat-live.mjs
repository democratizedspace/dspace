import { writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { forwardLive, runBrowserProbe } from './staging-chat-live-browser.mjs';
import { target } from './staging-chat-live-contract.mjs';

const [runnerRevision, runId, runAttempt, approval, resultFile] =
  process.argv.slice(2);
async function main() {
  if (
    process.argv.length !== 7 ||
    !/^[a-f0-9]{40}$/.test(runnerRevision) ||
    !/^\d+$/.test(runId) ||
    runAttempt !== '1' ||
    approval !== 'run-one-staging-aaf6ecd' ||
    resultFile !== '/artifacts/staging-chat-live.json'
  ) {
    throw new Error('dispatch-scope-invalid');
  }
  const startedAt = new Date().toISOString();
  const browser = await chromium.launch({ headless: true, timeout: 15_000 });
  try {
    await runBrowserProbe(browser, { forward: forwardLive });
  } finally {
    await browser.close();
  }
  // This file is the only output retained from a run. No request IDs, response
  // text, prompt, browser capture, relay credentials, or log excerpts.
  writeFileSync(
    resultFile,
    JSON.stringify({
      schema: 'dspace-staging-chat-live-v1',
      environment: 'staging',
      transport: 'live',
      candidateRevision: target.revision,
      candidateVersion: target.version,
      model: target.model,
      provider: 'token-place',
      runnerRevision,
      runId,
      runAttempt: 1,
      startedAt,
      completedAt: new Date().toISOString(),
      passed: true,
    }) + '\n',
    { flag: 'wx', mode: 0o600 }
  );
}

main().catch(() => {
  // Playwright failures can include rendered text and request detail.
  console.error(
    'Live staging Chat proof did not complete; raw details withheld.'
  );
  process.exitCode = 1;
});
