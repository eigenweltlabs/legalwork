import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { changeScope } from './change-scope.mjs';

const { parse } = createRequire(new URL('../../apps/desktop/package.json', import.meta.url))('yaml');
const workflow = name => parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'), { uniqueKeys: true });
const main = workflow('ci-tests');
function condition(expression, scope, { engine = 'skipped', event = 'pull_request', inputs = {}, os = 'Linux', sandbox = 'skipped', guest = 'skipped', labels = [] } = {}) {
  const needs = { changes: { result: 'success', outputs: Object.fromEntries(Object.entries(scope).map(([key, value]) => [key, String(value)])) },
    'opencode-derivative': { result: engine }, 'sandbox-runtime': { result: sandbox }, 'sandbox-guest-x64': { result: guest }, 'sandbox-guest-arm64': { result: guest }, 'pr-renderer': { result: 'success' }, 'engine-runtime-linux': { result: guest }, 'engine-build-inputs': { result: 'success' } };
  const js = expression.replace(/needs\.([\w-]+)/g, 'needs["$1"]').replace(/inputs\.([\w-]+)/g, 'inputs["$1"]').replace('github.event.pull_request.labels.*.name', 'github.event.pull_request.labels.map(label => label.name)');
  return Boolean(Function('needs', 'github', 'inputs', 'runner', 'always', 'cancelled', 'contains', 'fromJSON', `return (${js});`)(needs,
    { event_name: event, event: { pull_request: { labels: labels.map(name => ({ name })) } } }, { replay_pr: '', 'host-checks': '[]', ...inputs }, { os }, () => true, () => false, (values, value) => values.includes(value), JSON.parse));
}

test('unit jobs start independently while integration jobs require the verified engine', () => {
  const ui = changeScope(['apps/app/src/components/ui/button.tsx']);
  assert.equal(condition(main.jobs['opencode-derivative'].if, ui), false);
  assert.equal(condition(main.jobs['unit-tests'].if, ui), true);
  const steps = main.jobs['unit-tests'].steps;
  assert.equal(condition(steps.find(step => step.name === 'Run app unit tests').if, ui), true);
  const integration = workflow('ci-engine-tests').jobs.tests;
  const engineJob = main.jobs['engine-tests-mac'];
  const e2e = integration.steps.find(step => step.name === 'Run e2e tests');
  assert.equal(condition(e2e.if, ui, { inputs: { app: false, server: false, 'engine-required': true } }), false);
  assert.equal(steps.some(step => step.uses === './.github/actions/setup-opencode'), false);
  assert.deepEqual(main.jobs['unit-tests'].needs, ['changes', 'pr-renderer']);
  assert.equal(main.jobs['unit-tests'].env.LEGALWORK_TEST_OPENCODE_BIN, '');
  const session = changeScope(['apps/app/src/react-app/domains/session/send.ts']);
  assert.equal(condition(main.jobs['opencode-derivative'].if, session), true);
  assert.equal(condition(main.jobs['unit-tests'].if, session, { engine: 'failure' }), true);
  assert.equal(condition(main.jobs['unit-tests'].if, session, { engine: 'success' }), true);
  assert.equal(condition(engineJob.if, ui), false);
  for (const engine of ['failure', 'cancelled', 'skipped']) assert.equal(condition(engineJob.if, session, { engine }), true);
  assert.equal(condition(engineJob.if, session, { engine: 'success' }), true);
  assert.equal(condition(e2e.if, session, { inputs: { app: true, server: true, 'engine-required': true } }), true);
  assert.ok(!engineJob.needs.includes('unit-tests'));
  assert.ok(main.jobs['legalwork-tests'].needs.includes('unit-tests'));
  assert.ok(main.jobs['legalwork-tests'].needs.includes('engine-tests-mac'));
  assert.ok(main.jobs['legalwork-tests'].needs.includes('engine-tests-linux'));
  assert.ok(engineJob.needs.includes('opencode-derivative'));
});

test('Linux unit workers keep registered OAuth callback ports out of ephemeral allocation', () => {
  const steps = main.jobs['unit-tests'].steps;
  const reserve = steps.find(step => step.name === 'Reserve fixed sign-in ports from Linux ephemeral allocation');
  assert.equal(condition(reserve.if, changeScope(null)), true);
  assert.equal(condition(reserve.if, changeScope(null), { os: 'macOS' }), false);
  assert.equal(condition(reserve.if, changeScope(['apps/app/src/components/ui/button.tsx'])), false);
  assert.ok(steps.indexOf(reserve) < steps.findIndex(step => step.name === 'Install dependencies'));
  const source = readFileSync(new URL('../../apps/server/src/loopback-ports.ts', import.meta.url), 'utf8');
  const [, first, last] = source.match(/LOOPBACK_CALLBACK_RANGE = \{ first: (\d+), last: (\d+) \}/);
  assert.deepEqual([first, last], ['47000', '48999'], 'Update the reserved range when the sign-in callback range changes');
  const directory = mkdtempSync(path.join(tmpdir(), 'ci-callback-reservation-'));
  try {
    for (const existing of ['', '30000-30005,45000']) {
      writeFileSync(path.join(directory, 'cat'), '#!/bin/sh\nprintf "%s" "$EXISTING_RESERVED_PORTS"\n', { mode: 0o755 });
      writeFileSync(path.join(directory, 'sudo'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
      const result = execFileSync('bash', ['-eu', '-c', reserve.run], { encoding: 'utf8', env: { ...process.env, PATH: directory + path.delimiter + process.env.PATH, EXISTING_RESERVED_PORTS: existing } });
      assert.equal(result, `sysctl\n-w\nnet.ipv4.ip_local_reserved_ports=${existing ? existing + ',' : ''}47000-48999\n`);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('documentation and focused manual acceptance do not accidentally launch full unit suites', () => {
  assert.equal(condition(main.jobs['unit-tests'].if, changeScope(['docs/user-guide/chat.md'])), false);
  for (const key of ['mac_signing_acceptance', 'windows_archive_acceptance', 'native_source_acceptance']) {
    assert.equal(condition(main.jobs['unit-tests'].if, changeScope(null), { engine: 'success', event: 'workflow_dispatch', inputs: { [key]: true } }), false);
  }
  assert.equal(condition(main.jobs['unit-tests'].if, changeScope(null), { engine: 'success', event: 'workflow_dispatch', inputs: { package_desktop: true } }), true);
});

test('failed prerequisites cannot become successful selected-check summaries', () => {
  const gate = main.jobs['legalwork-tests'];
  assert.equal(gate.name, 'legalwork-tests (${{ matrix.os }})');
  assert.deepEqual(gate.strategy.matrix.os, ['ubuntu-latest', 'macos-14']);
  assert.equal(gate.if, 'always()');
  assert.deepEqual([...gate.needs].sort(), Object.keys(main.jobs).filter(key => !['ci-result', 'legalwork-tests'].includes(key)).sort());
  const summary = main.jobs['ci-result'];
  assert.equal(summary.if, 'always()');
  assert.equal(summary.needs, 'legalwork-tests');
  const step = summary.steps[0];
  assert.equal(step.env.REQUIRED_RESULT, '${{ needs.legalwork-tests.result }}');
  for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
    const check = () => execFileSync('bash', ['-c', step.run], { env: { REQUIRED_RESULT: result } });
    if (result === 'success') assert.doesNotThrow(check);
    else assert.throws(check);
  }
  const script = gate.steps[0].run;
  const run = results => execFileSync('bash', ['-c', script], { env: { ...process.env, RESULTS: JSON.stringify(results) }, stdio: 'pipe' });
  assert.doesNotThrow(() => run({ build: { result: 'success' }, unrelated: { result: 'skipped' } }));
  assert.throws(() => run({ build: { result: 'failure' }, dependent: { result: 'skipped' } }));
  assert.throws(() => run({ build: { result: 'cancelled' } }));
});

test('all six package jobs retain storage checks without a duplicate six-host suite', () => {
  const packaging = workflow('ci-desktop-packaging').jobs['package-smoke'];
  const matrix = packaging.strategy.matrix.slice(3, -2).trim().replace(/inputs\.([\w-]+)/g, 'inputs["$1"]').replace('github.event.pull_request.labels.*.name', 'github.event.pull_request.labels.map(label => label.name)');
  const selected = Function('inputs', 'fromJSON', `return (${matrix});`)({ 'windows-only': false }, JSON.parse);
  assert.equal(selected.include.length, 6);
  const commands = packaging.steps.map(step => step.run ?? '').join('\n');
  for (const file of ['native-config-state.test.ts', 'connectors/storage-transition.test.ts', 'agent-sandbox/project-approvals.test.ts']) assert.ok(commands.includes(file));
  assert.equal(main.jobs['native-storage-acceptance'], undefined);
});

test('required PR workflows have job filtering, and reusable/manual workflows stay opt-in', () => {
  assert.equal(main.on.pull_request.paths, undefined);
  assert.ok(main.jobs.changes);
  for (const name of ['ci-i18n', 'ci-legalwork-ui-mcp', 'ci-docx']) assert.equal(workflow(name).on.pull_request, undefined);
  assert.ok(main.jobs.changes.steps.some(step => step.run?.includes('i18n-audit.mjs --ci')));
  assert.ok(main.jobs.changes.steps.some(step => step.run?.includes('npm publish --dry-run')));
  assert.equal(main.jobs.docx.uses, './.github/workflows/ci-docx.yml');
  for (const name of ['ci-opencode-derivative', 'ci-opencode-source-hosts', 'ci-desktop-packaging', 'ci-windows-opencode-install', 'mac-engine-signing-acceptance', 'ci-engine-tests', 'ci-sandbox-validation', 'ci-prepare-engine-runtime']) {
    assert.deepEqual(Object.keys(workflow(name).on), ['workflow_call']);
  }
  for (const file of readdirSync(new URL('../../.github/workflows/', import.meta.url))) {
    const config = workflow(file.slice(0, -4));
    for (const job of Object.values(config.jobs)) {
      for (const dependency of [job.needs ?? []].flat()) assert.ok(config.jobs[dependency], `${file}: unknown dependency ${dependency}`);
    }
  }
});

test('the native QEMU smoke check reports a stalled process and preserves nonzero exits', () => {
  const prepare = parse(readFileSync(new URL('../../.github/actions/prepare-sandbox-runtime/action.yml', import.meta.url), 'utf8'));
  const step = prepare.runs.steps.find(step => step.name === 'Verify native runtime before reuse or shipping');
  const code = step.run.match(/node -e '([^']+)'/)[1];
  for (const [program, expected, timedOut] of [
    ['setInterval(() => {}, 1000)', 1, true],
    ['process.exit(7)', 7, false],
    ['console.log("fixture QEMU version")', 0, false],
  ]) {
    const preload = `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const spawn = cp.spawnSync;
      cp.spawnSync = (command, args, options) => {
        assert.deepEqual(args, ['--version']);
        assert.ok(options.timeout > 0 && options.timeout <= 60000, 'Runtime probe needs a bounded deadline');
        assert.equal(options.windowsHide, true);
        return spawn(process.execPath, ['-e', ${JSON.stringify(program)}], { ...options, timeout: ${timedOut ? 200 : 5000} });
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64'), '-e', code], {
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, expected, result.stderr);
    if (timedOut) assert.match(result.stderr, /ETIMEDOUT/);
  }
});


test('PR targets prepare and validate their own native bytes without a global host barrier', () => {
  assert.equal(main.jobs['sandbox-engine'], undefined);
  assert.match(main.jobs['sandbox-runtime'].if, /github.event_name == 'workflow_dispatch'/);
  const validators = Object.entries(main.jobs).filter(([id]) => id.startsWith('sandbox-validation-'));
  const engines = Object.entries(main.jobs).filter(([id]) => id.startsWith('engine-tests-'));
  const targets = [];
  for (const [id, job] of [...validators, ...engines]) {
    const arch = job.with.arch;
    if (id.startsWith('sandbox-validation-')) assert.equal(job.with['dependency-cache'] ?? true, id !== 'sandbox-validation-win32-arm64');
    const guest = `sandbox-guest-${arch}`;
    assert.ok(job.needs.includes(guest), id);
    assert.ok(!job.needs.includes(`sandbox-guest-${arch === 'x64' ? 'arm64' : 'x64'}`), id);
    const prepare = main.jobs[guest];
    assert.equal(prepare.with.guest_only, true);
    assert.equal(prepare.with.publish_runtime, false);
    assert.equal(prepare.with.targets, `linux-${arch}`);
    assert.equal(condition(prepare.if, changeScope(null)), true);
    assert.equal(condition(prepare.if, changeScope(null), { labels: ['skip-sandbox-tests'] }), false);
    assert.equal(condition(prepare.if, changeScope(null), { event: 'workflow_dispatch' }), false);
    const platform = job.with.platform ?? (arch === 'arm64' ? 'darwin' : 'linux');
    targets.push(`${platform}-${arch}`);
    const body = workflow(job.uses.split('/').at(-1).slice(0, -4)).jobs.tests;
    assert.ok(body.steps.some(step => step.uses === './.github/actions/prepare-sandbox-runtime'), id);
    assert.ok(body.steps.some(step => step.uses === './.github/actions/test-sandbox-runtime'), id);
    assert.ok(body.steps.some(step => step.name === 'Unpack exact same-run runtime'), id);
  }
  assert.deepEqual(targets.sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']);
  const native = workflow('ci-sandbox-validation');
  assert.equal(native.on.workflow_call.inputs['dependency-cache'].default, true);
  assert.equal(native.jobs.tests.steps.find(step => step.uses === './.github/actions/install-dependencies').with.cache, '${{ inputs.dependency-cache }}');
  const integration = workflow('ci-engine-tests').jobs.tests;
  assert.equal(integration.steps.find(step => step.name === 'Prepare checksum-pinned Node for worker tests').if, 'inputs.engine-required');
  const validate = integration.steps.find(step => step.uses === './.github/actions/test-sandbox-runtime');
  assert.equal(validate.if, 'inputs.runtime-required && !inputs.protected-only');
  assert.equal(integration.steps.find(step => step.name === 'Verify the shipped engine uses protected execution').if, 'inputs.runtime-required');
  const protectedStep = integration.steps.find(step => step.name === 'Verify the shipped engine uses protected execution');
  assert.equal(protectedStep.env.LEGALWORK_SANDBOX_INTEGRATION, '1');
  assert.ok(protectedStep.run.includes('agent-sandbox/engine.integration.test.ts'));
  assert.ok(!protectedStep.run.includes('legalwork-skill-resources.integration.test.ts'));
  const resources = integration.steps.find(step => step.name === 'Verify workflow resources with the shipped engine');
  assert.equal(condition(resources.if, changeScope(null), { inputs: { server: true, 'runtime-required': true } }), false);
  assert.equal(condition(resources.if, changeScope(null), { inputs: { server: false, 'runtime-required': true } }), true);
  assert.equal(condition(resources.if, changeScope(null), { inputs: { server: false, 'runtime-required': false } }), false);
  const general = integration.steps.find(step => step.name === 'Run server engine integration tests');
  assert.equal(general.env.LEGALWORK_TEST_WORKERS, '${{ inputs.engine-workers }}');
  assert.equal(main.jobs['engine-tests-linux'].with['engine-workers'], 4);
  assert.equal(main.jobs['engine-tests-mac'].with['engine-workers'], 2);
  assert.equal(integration.env.LEGALWORK_TEST_WORKERS, '2');
  assert.equal(condition(main.jobs['sandbox-validation-win32-arm64'].if, changeScope(null), { guest: 'success' }), true);
  assert.equal(condition(main.jobs['sandbox-validation-win32-arm64'].if, changeScope(null), { guest: 'failure' }), false);
  assert.equal(condition(main.jobs['sandbox-validation-win32-arm64'].if, changeScope(null), { sandbox: 'success', event: 'workflow_dispatch' }), true);
});

test('cold engine-host runtime preparation overlaps compilation and failures gate the result', () => {
  assert.equal(changeScope(['.github/workflows/ci-prepare-engine-runtime.yml']).sandbox, true);
  for (const [platform, arch] of [['linux', 'x64']]) {
    const name = 'engine-runtime-' + platform;
    const prepare = main.jobs[name];
    assert.deepEqual(prepare.needs, ['changes', 'sandbox-guest-' + arch]);
    assert.equal(prepare.uses, './.github/workflows/ci-prepare-engine-runtime.yml');
    assert.equal(prepare.with.arch, arch);
    const engine = main.jobs['engine-tests-' + platform];
    assert.ok(engine.needs.includes(name));
    assert.match(engine.with['runtime-artifact'], new RegExp('needs\\.' + name + "\\.result == 'success'"));
    assert.equal(condition(engine.if, changeScope(null), { engine: 'success', guest: 'failure' }), false);
  }
  assert.equal(main.jobs['engine-runtime-mac'], undefined);
  assert.equal(main.jobs['engine-tests-mac'].with['runtime-artifact'], "${{ needs.sandbox-runtime.result == 'success' }}");
  const prepare = workflow('ci-prepare-engine-runtime').jobs.prepare;
  assert.ok(prepare.steps.some(step => step.uses === './.github/actions/prepare-sandbox-runtime'));
  assert.ok(!prepare.steps.some(step => step.uses === './.github/actions/install-dependencies'));
});

test('Mac Electron tests consume the Linux renderer only after source and output verification', () => {
  const producer = main.jobs['pr-renderer'];
  assert.equal(producer['runs-on'], 'ubuntu-latest');
  assert.ok(producer.steps.some(step => step.run?.includes('portable-assets.mjs seal renderer')));
  const steps = main.jobs['unit-tests'].steps;
  assert.equal(steps.some(step => step.run?.includes('@legalwork/app build')), false);
  const verify = steps.findIndex(step => step.run === 'node scripts/ci/portable-assets.mjs verify renderer');
  const electron = steps.findIndex(step => step.name === 'Verify workflow editing and close/restart decisions in Electron');
  assert.ok(verify >= 0 && verify < electron);
});


test('native archive extraction converts Windows drive paths before invoking GNU tar', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'runtime-unpack-'));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  try {
    writeFileSync(path.join(bin, 'cygpath'), '#!/bin/sh\nprintf "/d/runner temp/sandbox-runtime/sandbox-runtime.tgz"', { mode: 0o755 });
    writeFileSync(path.join(bin, 'tar'), `#!/bin/sh
case "$2" in *:*) exit 90;; esac
printf '%s' "$2" > "$ARCHIVE_TRACE"
`, { mode: 0o755 });
    const script = workflow('ci-sandbox-validation').jobs.tests.steps.find(step => step.name === 'Unpack exact same-run runtime').run;
    for (const [os, directory, expected] of [['Windows', 'D:\\runner temp', '/d/runner temp/sandbox-runtime/sandbox-runtime.tgz'], ['Linux', root, root + '/sandbox-runtime/sandbox-runtime.tgz']]) {
      const trace = path.join(root, 'archive');
      execFileSync('bash', ['-e', '-c', script], { cwd: root, env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, RUNNER_OS: os, RUNNER_TEMP: directory, ARCHIVE_TRACE: trace } });
      assert.equal(readFileSync(trace, 'utf8'), expected);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('PR and queue routing use the selected scope while manual acceptance retains full units', () => {
  const outputs = main.jobs.changes.outputs;
  const scope = { outputs: Object.fromEntries(Object.keys(outputs).map(key => [key, 'true'])) };
  const selected = (key, event, plan = {}, inputs = {}) => Function('github', 'inputs', 'steps', `return ${outputs[key].slice(3, -2)};`)(
    { event_name: event }, inputs, { scope, plan: { outputs: plan } });
  assert.equal(selected('units', 'workflow_dispatch'), 'true');
  assert.equal(selected('units', 'workflow_dispatch', {}, { replay_pr: '418' }), 'false');
  for (const event of ['pull_request', 'merge_group']) {
    assert.equal(selected('units', event), 'false');
    for (const key of ['engine', 'sandbox', 'docs', 'windows_meetings', 'windows_drafts']) {
      assert.equal(selected(key, event, { [key]: 'false' }), 'false');
      assert.equal(selected(key, event, { [key]: 'true' }), 'true');
    }
  }
});

test('development artifact recovery changes select real engine verification', () => {
  assert.equal(changeScope(['scripts/ci/recover-opencode-artifact.mjs']).engine, true);
});

test('focused PRs bypass the all-platform producer and isolated Linux VM checks run in their consumer', () => {
  const scope = { engine: true, sandbox: true, full_engine: false, focused: '[]',
    targets: '["linux"]', direct_linux: true, linux_arm: false, units: false, renderer: false };
  for (const event of ['pull_request', 'merge_group', 'workflow_dispatch']) {
    const opts = { event, inputs: { replay_pr: event === 'workflow_dispatch' ? '384' : '' } };
    for (const job of ['sandbox-guest-x64', 'sandbox-guest-arm64', 'sandbox-runtime', 'opencode-derivative', 'engine-tests-mac', 'unit-tests']) {
      assert.equal(condition(main.jobs[job].if, scope, opts), false, job);
    }
    const linux = main.jobs['engine-tests-linux'];
    assert.equal(condition(linux.if, scope, opts), true);
    assert.equal(condition(linux.with['runtime-required'].slice(3,-2), scope, opts), true);
    assert.equal(condition(linux.with['host-only'].slice(3,-2), scope, opts), true);
  }
  const focused = { ...scope, direct_linux: false, targets: '[]', sandbox: false, focused: '["fixture.test.ts"]' };
  assert.equal(condition(main.jobs['engine-tests-linux'].if, focused), true);
  assert.equal(condition(main.jobs['opencode-derivative'].if, focused), false);
});
