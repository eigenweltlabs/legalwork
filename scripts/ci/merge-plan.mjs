import path from 'node:path';
// Pull request and merge group checks. Release and manual acceptance workflows
// have separate inputs and must never inherit these reduced test selections.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { changeScope } from './change-scope.mjs';
import { changedPaths } from './sandbox-changes.mjs';
import { engineTestFiles, engineTestSelection } from './run-engine-tests.mjs';
import { isTestFile, isTestInput, testDependencies } from './test-dependencies.mjs';

const platforms = ['linux', 'darwin', 'win32'];
const engineImplementation = /^(?:packages\/opencode-release\/|(?:docs\/)?patches\/[^/]*opencode|scripts\/ci\/(?:[^/]*(?:opencode|mac-engine|engine-reuse|engine-tests|production-engine)[^/]*)|\.github\/(?:workflows\/ci-(?:opencode|engine-tests)|actions\/setup-opencode\/)|apps\/server\/src\/(?:managed-opencode|engine-client|opencode-(?:connection|engine|proxy|client))(?:[./-]|$))/;
const sandboxShared = /^(?:scripts\/sandbox\/|apps\/server\/resources\/agent-sandbox\/|\.github\/(?:workflows\/(?:ci-sandbox-validation|ci-prepare-engine-runtime|sandbox-runtime)|actions\/(?:prepare|build|test)-sandbox-runtime\/)|scripts\/ci\/(?:run-sandbox|sandbox-test|cache-sandbox|recover-sandbox|extract-runtime)|apps\/server\/src\/agent-sandbox\/(?:vm|host|protocol|filesystem|paths|permissions|network|engine-policy|integrity|acceleration|runtime|proxy-gate)(?:[./-]|$))/;
const packageInput = /(?:^|\/)package\.json$|^(?:pnpm-lock\.yaml|pnpm-workspace\.yaml|constants\.json)$/;
const engineDependency = /@opencode\/|@legalwork\/opencode-release|opencode-ai|^[-+]\s*"(?:opencodeVersion|opencodeCommit)"|(?:bun|effect)@\d|^[-+]\s*"(?:effect|bun|@effect\/[^"]+)":/;
const nativeTests = /^(?:apps\/server\/src\/(?:agent-sandbox|calculations)\/|scripts\/sandbox\/)/;
// These consumers use the protected engine and service. Boot, transport,
// filesystem, networking and permission implementations keep the native battery.
const serviceConsumer = /^apps\/server\/src\/(?:agent-sandbox\/(?:service|settings|sync|web|paid-search|search-provider)(?:\.test)?|opencode-plugins\/legalwork-sandbox(?:\.test)?|routes\/agent-sandbox)\.ts$/;
const windowsFile = /windows|win32|\.ps1$|mingw|^scripts\/sandbox\/pe-imports/;
const macFile = /macos|darwin|entitlements\.plist$/;
const linuxFile = /linux/;

export function mergePlan(files, { engineDepsChanged = true, realTests = [], affectedEngineTests = [], engineInputsUnknown = false } = {}) {
  const knownWorkspace = /^(?:apps\/(?:app|server|desktop|orchestrator)|packages\/(?:actaport-mcp|app-kit|legalwork-ui-mcp|openui|types|ui|opencode-release))\//;
  const fallback = files === null || files.some(file => /^(?:apps|packages)\//.test(file) && !knownWorkspace.test(file));
  const paths = files ?? [];
  const fullEngine = fallback || engineInputsUnknown || paths.some(file => !file.endsWith('.md') && (engineImplementation.test(file)
    || /^scripts\/ci\/(?:test-dependencies|affected-tests|engine-test-contracts|engine-inputs)\.mjs$/.test(file)
    || packageInput.test(file) && engineDepsChanged));
  const targets = new Set(fallback ? platforms : fullEngine ? ['linux'] : []);
  const focused = new Set(affectedEngineTests);
  let runtimeSuite = fullEngine;
  for (const file of paths) {
    if (file.endsWith('.md')) continue;
    // The application owns admission and permissions even when the VM image
    // itself is unchanged. Keep one real transport exercising that interface.
    if (/^apps\/server\/src\/(?:skill-package\.native\.test|global-tool-permissions|org-policy[^/]*|opencode-plugins\/legalwork-org-policy-guard)\.ts$/.test(file)
      || /^apps\/desktop\/(?:electron\/runtime\.mjs|scripts\/prepare-sidecar\.mjs)$/.test(file)) targets.add('linux');
    if (file.startsWith('.github/actions/setup-merge-engine/')) {
      for (const fixture of realTests.filter(test => test.endsWith('/engine-client.released.test.ts'))) focused.add(fixture);
    }
    if (file.endsWith('/skill-package.native.test.ts')) runtimeSuite = true;
    if (sandboxShared.test(file)) {
      runtimeSuite = true;
      const platform = windowsFile.test(file) ? 'win32' : macFile.test(file) ? 'darwin' : linuxFile.test(file) ? 'linux' : null;
      for (const target of platform ? [platform] : platforms) targets.add(target);
    } else if (nativeTests.test(file) || /\/legalwork-sandbox(?:\.|-)|\/routes\/agent-sandbox\./.test(file)) {
      targets.add('linux');
      if (!serviceConsumer.test(file)) runtimeSuite = true;
    }
    for (const test of realTests) {
      // Test files normally share a stem with their implementation. Keep
      // directly changed fixtures and existing integration tests for the plugin.
      const stem = test.replace(/(?:\.(?:e2e|integration|released|native))?\.test\.ts$/, '');
      if (file === test || file === stem + '.ts') focused.add(test);
    }
  }
  return { fullEngine, runtimeSuite, targets: platforms.filter(target => targets.has(target)), focused: [...focused].sort() };
}

export function electronChecks(files) {
  const groups = new Set();
  for (const file of files) {
    if (/^apps\/(?:desktop\/(?:electron|scripts)\/|app\/).*(?:unsaved-change|workflow-editor|shutdown|updater-quit)/.test(file)) groups.add('renderer');
    if (/^apps\/desktop\/(?:electron\/audio\/(?:dictation-hud[.-]|dictation-dock\.|hud-stopwatch\.)|scripts\/(?:run-dictation-hud|dictation-hud-regression)\.mjs$)/.test(file)) groups.add('stopwatch');
    if (/^apps\/desktop\/(?:electron|scripts)\/browser-autofill|^apps\/app\/.*browser-autofill/.test(file)) groups.add('autofill');
    else if (/^apps\/desktop\/(?:electron|scripts)\/(?:browser-|(?:run-)?preview-security)/.test(file)) groups.add('browser');
    if (/^apps\/(?:desktop\/(?:electron|scripts)\/(?:ris-pdf|browser-downloads|browser-project)|server\/src\/extensions\/ris-pdf)/.test(file)) groups.add('ris');
  }
  if (groups.has('browser')) groups.delete('autofill');
  return [...groups].sort();
}

export function hostChecks(files) {
  const checks = new Set();
  for (const file of files) {
    if (/^apps\/app\/scripts\/(?:e2e|session-switch|fs-engine|browser-entry|_util)\.mjs$/.test(file)) checks.add('app');
    if (file === 'apps/server/scripts/dev-node.test.mjs') checks.add('dev-node');
    if (file === 'apps/server/scripts/prompt-cache-engine.test.ts') checks.add('prompt-cache');
  }
  return [...checks].sort();
}

/**
 * `reaches(area, file)` says whether a changed workspace package file reaches the app
 * (`app`, `server`) or the app kit (`app-kit`), from the graph that selects each app's
 * tests (`packageReach`). Without it, every package file reaches all of them.
 */
export function portableAreas(files, reaches = () => true) {
  const areas = new Set();
  const add = (...items) => items.forEach(item => areas.add(item));
  for (const file of files) {
    if (file.endsWith('.md') || file === 'apps/server/src/core-skills.ts'
      || file.startsWith('docs/user-guide/')) continue;
    if (file.startsWith('packages/openui/')) add('openui');
    // The kit compiles against the shared packages it depends on.
    if (/^packages\/(?:types|ui)\//.test(file) && reaches('app-kit', file)) add('app-kit');
    if (file.startsWith('apps/app/') || file.startsWith('packages/ui/') || file.startsWith('packages/openui/')) add('app');
    else if (file.startsWith('apps/server/')) add('server');
    else if (file.startsWith('apps/desktop/') || file.startsWith('packages/actaport-mcp/')) add('desktop');
    else if (file.startsWith('apps/orchestrator/')) add('orchestrator');
    else if (file.startsWith('packages/types/')) add('app', 'server', 'desktop');
    // The kit's own job type-checks it and runs its tests. The app and the server run only
    // when they import or load the changed file; nothing outside the kit uses its tests.
    else if (file.startsWith('packages/app-kit/')) add('app-kit', ...isTestFile(file) ? [] : ['app', 'server'].filter(area => reaches(area, file)));
    else if (file.startsWith('scripts/') || file.startsWith('.github/') || file.startsWith('packages/opencode-release/')) add('tooling');
    else if (Object.values(changeScope([file])).every(Boolean)) add('app', 'app-kit', 'server', 'desktop', 'orchestrator', 'tooling');
  }
  return [...areas].sort();
}

/**
 * The `reaches` of `portableAreas` for these files, or none when they need no graph or it cannot be
 * read. `ref` reads the graph at that revision, as the replay does for each historical PR head.
 */
export function packageReach(files, { root = process.cwd(), ref } = {}) {
  if (!files.some(file => /^packages\/(?:app-kit|types|ui)\//.test(file) && !(file.startsWith('packages/app-kit/') && isTestFile(file)))) return undefined;
  try {
    const app = testDependencies('app', { root, ref }), server = testDependencies('server', { root, ref });
    return (area, file) => area === 'app-kit' ? app.reaches(file, 'packages/app-kit/') : (area === 'app' ? app : server).reaches(file, `apps/${area}/`);
  } catch (error) {
    console.warn(`Cannot read the workspace graph, so changed packages select all their consumers: ${error.message}`);
    return undefined;
  }
}

export function portableJobs(files, reaches) {
  const areas = portableAreas(files, reaches);
  const serverInputs = files.filter(file => /^(?:apps\/server\/|packages\/types\/)/.test(file));
  // Individual TS fixes normally have a small test set. Package and broad
  // changes can reach the entire portable suite. Each file runs on just one host.
  const split = serverInputs.length >= 4 || serverInputs.some(file => !/\.[cm]?[jt]sx?$/.test(file))
    || files.some(file => ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'].includes(file));
  return areas.flatMap(area => area === 'server' && split ? ['server-1', 'server-2'] : [area]);
}

export function mergeDiff(env = process.env) {
  const base = env.BASE_SHA, head = env.HEAD_SHA;
  const pr = env.EVENT_NAME === 'pull_request';
  const files = changedPaths(base ?? '', head ?? '', pr);
  if (files === null) throw new Error('Cannot resolve merge candidate SHAs');
  // Only inspect added/removed lines in manifests, without context from unrelated packages.
  const manifests = files.filter(file => packageInput.test(file));
  const delta = manifests.length ? execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--unified=0',
    pr ? base + '...' + head : base + '..' + head, '--', ...manifests], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }) : '';
  const changedLines = delta.split('\n').filter(line => /^[-+][^-+]/.test(line));
  return { files, engineDepsChanged: changedLines.some(line => engineDependency.test(line)),
    docxDepsChanged: changedLines.some(line => /@eigenpal\/docx-|prosemirror-|(?:fflate|jszip)@|"(?:fflate|jszip)":/.test(line)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { files, engineDepsChanged, docxDepsChanged } = mergeDiff();
  const selection = changeScope(files).server && files.some(file => isTestInput('server', file)) ? engineTestSelection(files, {base:process.env.BASE_SHA})
    : { realTests: engineTestFiles(path.resolve('apps/server/src')).map(test => path.relative(process.cwd(), test)) };
  const plan = mergePlan(files, { engineDepsChanged, ...selection });
  const has = pattern => files.some(file => pattern.test(file));
  const host = hostChecks(files);
  const electron = electronChecks(files);
  const native = host.length > 0 || plan.fullEngine || plan.targets.some(target => target !== 'win32') || plan.focused.length > 0;
  const linuxArm = plan.targets.length === 3 || has(/linux[-_/]arm64|aarch64-linux/);
  const encodedFiles = JSON.stringify(files);
  const result = {
    changed_files: Buffer.byteLength(encodedFiles, 'utf8') <= 32768 ? encodedFiles : 'null',
    protected_only: !plan.runtimeSuite && plan.targets.length === 1 && plan.targets[0] === 'linux',
    direct_linux: !plan.fullEngine && !linuxArm && plan.targets.length === 1 && plan.targets[0] === 'linux',
    linux_arm: linuxArm,
    docx: docxDepsChanged || has(/(?:apps\/app\/.*(?:docx|word-addin|office-editor-boundary)|scripts\/docx|\.docx$|\.github\/workflows\/ci-docx|patches\/[^/]*docx)/),
    docs: has(/^(?:docs\/user-guide\/|scripts\/(?:gen-core-skills|help-)|apps\/server\/(?:src\/core-skills\.ts|resources\/core-opencode\/))/),
    areas: JSON.stringify(portableJobs(files, packageReach(files))), full_engine: plan.fullEngine, engine: native, sandbox: plan.targets.length > 0, targets: JSON.stringify(plan.targets),
    focused: JSON.stringify(plan.focused), host_checks: JSON.stringify(host),
    renderer: electron.includes('renderer'), electron: JSON.stringify(electron),
    windows_drafts: has(/(?:apps\/server\/src\/(?:email-drafts|calendar-event-drafts)\/|apps\/server\/src\/(?:connectors|windows-native)\/smime|apps\/desktop\/.*(?:outlook|mail-draft|support-bundle|windows-update)|scripts\/test-drafts|scripts\/release\/windows-signing)/),
    windows_meetings: has(/^apps\/desktop\/.*(?:meeting|recorder|capture-helper)/),
  };
  for (const [name, value] of Object.entries(result)) appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + value + '\n');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### Merge checks\n\n' + Object.entries(result).filter(([k]) => k !== 'changed_files').map(([k,v]) => '- ' + k + ': ' + v).join('\n') + '\n');
}
