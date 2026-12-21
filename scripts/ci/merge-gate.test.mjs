import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { electronChecks, hostChecks, mergeDiff, mergePlan, portableAreas, portableJobs } from './merge-plan.mjs';
import { lastPublished, alphaTargets } from './alpha-candidate.mjs';
import { enableDevQueue, queuedRuleset } from './dev-queue-ruleset.mjs';

test('bundled help, ordinary SDK consumers and typed UI are portable; engine policy and shared VM changes use native checks', () => {
  const docs = ['apps/server/src/core-skills.ts', 'docs/user-guide/chat.md'];
  assert.deepEqual(mergePlan(docs), { fullEngine: false, runtimeSuite: false, focused: [], targets: [] });
  assert.equal(mergePlan(['apps/server/src/agent-sandbox/service.ts']).runtimeSuite, false);
  for (const input of ['agent-sandbox/host.ts', 'agent-sandbox/raw-http-node.test.ts', 'skill-package.native.test.ts']) {
    assert.equal(mergePlan(['apps/server/src/' + input, 'apps/server/src/agent-sandbox/service.ts']).runtimeSuite, true);
  }
  assert.deepEqual(electronChecks(['apps/desktop/scripts/ris-pdf-regression.mjs']), ['ris']);
  assert.deepEqual(electronChecks(['apps/desktop/electron/browser-autofill.mjs']), ['autofill']);
  assert.deepEqual(electronChecks(['apps/desktop/electron/browser-panel.mjs', 'apps/desktop/scripts/browser-autofill-regression.mjs']), ['browser']);
  assert.deepEqual(electronChecks(['apps/app/tests/fixtures/workflow-editor-dirty.tsx']), ['renderer']);
  for (const path of ['electron/audio/hud-stopwatch.mjs', 'electron/audio/dictation-hud-renderer.js', 'scripts/run-dictation-hud.mjs', 'scripts/dictation-hud-regression.mjs']) {
    assert.deepEqual(electronChecks(['apps/desktop/' + path]), ['stopwatch']);
  }
  assert.deepEqual(hostChecks(['apps/server/scripts/dev-node.test.mjs', 'apps/app/scripts/e2e.mjs']), ['app', 'dev-node']);
  assert.deepEqual(portableJobs(['apps/server/src/routes/files.ts']), ['server']);
  assert.deepEqual(portableJobs(['apps/server/package.json']), ['server-1', 'server-2']);
  assert.deepEqual(portableAreas(docs), []);
  assert.deepEqual(portableAreas(['packages/openui/src/catalog.tsx']), ['app', 'openui']);
  assert.equal(mergePlan(['apps/server/package.json'], { engineDepsChanged: false }).fullEngine, false);
  assert.equal(mergePlan(['apps/server/src/managed-opencode.ts']).fullEngine, true);
  assert.equal(mergePlan(['apps/server/src/opencode-plugins/pdf-reading.integration.test.ts'], {
    realTests: ['apps/server/src/opencode-plugins/pdf-reading.integration.test.ts'],
  }).focused.length, 1);
  assert.deepEqual(mergePlan(['apps/server/src/agent-sandbox/host-windows.ts']).targets, ['win32']);
  assert.deepEqual(mergePlan(['apps/server/src/agent-sandbox/permissions.ts']).targets, ['linux', 'darwin', 'win32']);
  assert.deepEqual(mergePlan(['apps/new-component/src/foo.ts']), mergePlan(null));
});

test('the app kit has its own job; the app and the server run where they reach the changed kit file', () => {
  assert.deepEqual(portableAreas(['packages/app-kit/src/sdk/wire.test.ts']), ['app-kit']);
  assert.deepEqual(portableAreas(['packages/app-kit/src/components/table.tsx']), ['app', 'app-kit', 'server']);
  const reaches = (area, file) => area === 'app' || file.endsWith('/catalog.ts');
  assert.deepEqual(portableJobs(['packages/app-kit/src/components/table.tsx'], reaches), ['app', 'app-kit']);
  assert.deepEqual(portableJobs(['packages/app-kit/src/catalog.ts'], reaches), ['app', 'app-kit', 'server']);
  assert.deepEqual(portableAreas(['packages/types/src/connectors.ts'], () => false), ['app', 'desktop', 'server']);
  assert.deepEqual(portableAreas(['packages/types/src/apps.ts'], area => area === 'app-kit'), ['app', 'app-kit', 'desktop', 'server']);
  assert.ok(portableAreas(['pnpm-lock.yaml']).includes('app-kit'));
  assert.deepEqual(mergePlan(['packages/app-kit/src/index.ts'], { engineDepsChanged: false }), { fullEngine: false, runtimeSuite: false, focused: [], targets: [] });
});

test('queue range includes each PR, tracks deleted paths and reads changed dependency versions', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'merge-group-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const put = (file, value) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), value); };
  const commit = () => { git('add', '-A'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-q');
    put('package.json', '{\n "effect": "1",\n "pdf-lib": "1"\n}\n');
    put('apps/server/src/agent-sandbox/permissions.ts', 'old'); const base = commit();
    put('package.json', '{\n "effect": "1",\n "pdf-lib": "2"\n}\n'); const pr = commit();
    rmSync(path.join(root, 'apps/server/src/agent-sandbox/permissions.ts')); const group = commit();
    put('package.json', '{\n "effect": "2",\n "pdf-lib": "2"\n}\n'); const engine = commit();
    const planModule = new URL('./merge-plan.mjs', import.meta.url);
    const diff = (event, head) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
      'import { mergeDiff } from ' + JSON.stringify(planModule.href) + '; console.log(JSON.stringify(mergeDiff()))'], { cwd: root,
      env: { ...process.env, EVENT_NAME: event, BASE_SHA: base, HEAD_SHA: head } }));
    assert.deepEqual(diff('pull_request', pr), { files: ['package.json'], engineDepsChanged: false, docxDepsChanged: false });
    const result = diff('merge_group', group);
    assert.deepEqual(result.files, ['apps/server/src/agent-sandbox/permissions.ts', 'package.json']);
    assert.deepEqual(mergePlan(result.files, result).targets, ['linux', 'darwin', 'win32']);
    assert.equal(diff('merge_group', engine).engineDepsChanged, true);
    put('package.json', '{"@eigenpal/docx-editor-core":"2"}');
    assert.equal(diff('merge_group', commit()).docxDepsChanged, true);
    assert.throws(() => mergeDiff({ BASE_SHA: '', HEAD_SHA: group }), /Cannot resolve/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('coalesced alpha candidates only skip changes already published on all supported targets', () => {
  const runs = ['superseded', 'docs', 'partial', 'published'].map(id => ({ id, head_sha: id, event: 'push', head_branch: 'dev', conclusion: 'success' }));
  const jobs = id => alphaTargets.slice(0, id === 'partial' ? 2 : 3).map(target => ({ name: 'Build + Publish alpha (' + target + ')',
    conclusion: id === 'docs' ? 'skipped' : 'success', steps: [{ name: 'Publish complete alpha', conclusion: 'success' }] }));
  assert.equal(lastPublished(runs, jobs, sha => sha !== 'superseded'), 'published');
  assert.equal(lastPublished(runs.slice(1, 3), jobs, () => true), undefined);
});

test('queue payload preserves protection and fails closed on unexpected branch coverage or required checks', () => {
  const protection = { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true,
    required_status_checks: ['ubuntu-latest', 'macos-14'].map(os => ({ context: 'legalwork-tests (' + os + ')', integration_id: 15368 })) } };
  const before = { name: 'prod', target: 'branch', enforcement: 'active', conditions: { ref_name: { include: ['refs/heads/dev'], exclude: [] } },
    bypass_actors: [], rules: [{ type: 'deletion' }, { type: 'pull_request', parameters: { allowed_merge_methods: ['squash'] } }, protection] };
  const after = queuedRuleset(before);
  assert.equal(after.rules[2].parameters.strict_required_status_checks_policy, false);
  assert.deepEqual(after.rules[2].parameters.required_status_checks, protection.parameters.required_status_checks);
  assert.deepEqual(after.rules.slice(0, 2), before.rules.slice(0, 2));
  assert.equal(after.rules[3].parameters.grouping_strategy, 'ALLGREEN');
  assert.deepEqual(queuedRuleset(after), after);
  assert.throws(() => queuedRuleset({ ...before, conditions: { ref_name: { include: ['~ALL'], exclude: [] } } }));
  const handler = Buffer.from('on:\n  merge_group:\n    types: [checks_requested]\n    branches: [dev]\n');
  let live = before, writes = 0;
  const gh = (args, input) => {
    if (args[1].includes('/contents/')) return JSON.stringify({ content: handler.toString('base64') });
    if (args.includes('PUT')) { live = JSON.parse(input); writes++; }
    return JSON.stringify(live);
  };
  assert.throws(() => enableDevQueue(gh, Buffer.from('old route')), /landed dev/);
  enableDevQueue(gh, handler);
  enableDevQueue(gh, handler);
  assert.equal(writes, 1);
  protection.parameters.required_status_checks.push({ context: 'unknown' });
  assert.throws(() => queuedRuleset(before));
});

test('affected test selection follows a dependency and preserves the owning suite for a deleted file', async () => {
  const { affectedTests } = await import('./affected-tests.mjs');
  const selected = affectedTests('server', ['apps/server/src/back-office/project-record-fields.ts']);
  assert.ok(selected.some(file => file.endsWith('/back-office/project-records.test.ts')));
  assert.ok(selected.every(file => file.startsWith(path.resolve('apps/server/'))));
  assert.equal(affectedTests('server', ['apps/server/src/deleted-source.ts']), null);
});

test('timings count failed gates and require signed availability on all three platforms', async () => {
  const { gateTiming } = await import('./gate-timings.mjs');
  const start = '2026-11-01T00:00:00Z', end = '2026-11-01T00:04:59Z';
  const run = { event: 'pull_request', created_at: start };
  const gates = ['ubuntu-latest', 'macos-14'].map(os => ({ name: 'legalwork-tests (' + os + ')', conclusion: 'success', completed_at: end }));
  assert.equal(gateTiming(run, gates).seconds, 299);
  assert.equal(gateTiming(run, gates.slice(1)).seconds, null);
  const success = name => ({ name, conclusion: 'success', completed_at: end });
  const builds = alphaTargets.map((target, i) => ({ name: 'Build + Publish alpha (' + target + ')', conclusion: 'success',
    steps: [success(i ? 'Verify signed Windows artifacts' : 'Package Electron alpha (macOS, signed + notarized)'), success('Publish complete alpha')] }));
  const producer = { name: 'opencode-engine / build', steps: [success('Download the independently pinned production engine cache')] };
  const alpha = { ...run, event: 'push', head_branch: 'dev', path: '.github/workflows/alpha-macos-aarch64.yml' };
  assert.equal(gateTiming(alpha, builds), null);
  assert.deepEqual(gateTiming(alpha, [...builds, producer]), { kind: 'warm-alpha', seconds: 299 });
  assert.equal(gateTiming(alpha, [...builds.slice(1), producer]).seconds, null);
  const skipped = builds.map(job => ({ name: job.name, conclusion: 'skipped' }));
  assert.deepEqual(gateTiming(alpha, [...skipped, producer]), { kind: 'warm-alpha', seconds: null });
  assert.equal(gateTiming({ ...alpha, path: '.github/workflows/release-macos-aarch64.yml' }, [...builds, producer]), null);
  const manual = { ...alpha, event: 'workflow_dispatch' };
  assert.equal(gateTiming(manual, [...skipped, producer, { name: 'portable-version', conclusion: 'skipped' }]), null);
  assert.deepEqual(gateTiming(manual, [...skipped, producer, { name: 'portable-version', conclusion: 'failure' }]), { kind: 'warm-benchmark', seconds: null });
  const uploads = builds.map((job, i) => ({ ...job, steps: [job.steps[0], success(i ? 'Upload signed Windows test artifacts' : 'Upload signed Mac test artifacts')] }));
  assert.equal(gateTiming(manual, [...uploads, producer]).seconds, 299);
  assert.equal(gateTiming(alpha, [...uploads, producer]).seconds, null);
  const brokenDownload = { ...producer, steps: [{ ...producer.steps[0], conclusion: 'failure' }] };
  assert.equal(gateTiming(alpha, [...skipped, brokenDownload]).seconds, null);
});

test('alpha rollout timings include every completed dev push since rollout', async () => {
  const { alphaRunsSince } = await import('./gate-timings.mjs');
  const since = '2026-11-10T12:00:00Z';
  const runs = Array.from({ length: 101 }, (_, id) => ({ id, conclusion: id === 100 ? 'failure' : 'success' }));
  const selected = alphaRunsSince(since, endpoint => {
    const url = new URL(endpoint, 'https://api.github.com/');
    assert.equal(url.pathname, '/workflows/alpha-macos-aarch64.yml/runs');
    for (const [key, value] of Object.entries({ branch: 'dev', event: 'push', status: 'completed', created: '>=' + since }))
      assert.equal(url.searchParams.get(key), value);
    const offset = (Number(url.searchParams.get('page')) - 1) * 100;
    return { total_count: runs.length, workflow_runs: runs.slice(offset, offset + 100) };
  });
  assert.deepEqual(selected, runs);
  assert.throws(() => alphaRunsSince(since, () => ({ total_count: 1001, workflow_runs: [] })), /1,000/);
  assert.throws(() => alphaRunsSince(since, () => ({ total_count: 2, workflow_runs: [runs[0], runs[0]] })), /changed/);
  assert.throws(() => alphaRunsSince('yesterday'), /UTC/);
});

test('report only failed steps that passed on a rerun of the same run', async () => {
  const { recoveredSteps } = await import('./gate-timings.mjs');
  const red = { name: 'portable (app)', conclusion: 'failure', steps: [
    { name: 'Install', conclusion: 'success' }, { name: 'Run fixtures', conclusion: 'failure' }] };
  assert.deepEqual(recoveredSteps([red], [red]), []);
  assert.deepEqual(recoveredSteps([red], [{ name: red.name, conclusion: 'success' }]), [{ job: red.name, step: 'Run fixtures' }]);
});

test('hosted cohort scores use the first observation per PR on a single revision and keep the denominator', async () => {
  const { replayScores } = await import('./gate-timings.mjs');
  const row = (id, pr, head, seconds) => ({ id, pr, head, seconds, kind: 'replay' });
  const scores = replayScores([row(4, 1, 'a', 100), row(2, 2, 'a', null), row(1, 1, 'a', 310), row(3, 1, 'b', 300)],
    [1, 2, 3].map(number => ({ number })));
  assert.deepEqual(scores.a, { total: 3, withinFiveMinutes: 0, late: [1], failed: [2], unmeasured: [3] });
  assert.deepEqual(scores.b, { total: 3, withinFiveMinutes: 1, late: [], failed: [], unmeasured: [2, 3] });
});
