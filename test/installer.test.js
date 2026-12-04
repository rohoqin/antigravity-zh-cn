'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const { execFileSync } = require('node:child_process');
const asar = require('../lib/asar-engine');
const {
  getCandidateAsarPaths,
  findAsarPath,
  validateNodeVersion,
  isPowerToolsLauncherApp,
  detectPowerToolsPlugin,
  POWERTOOLS_LAUNCHER_BUNDLE_ID
} = require('../lib/paths');
const macosBundle = require('../lib/macos-bundle');
const {
  TAGS,
  MENU_TAGS,
  validateSyntax,
  stripInjectedChinese,
  stripInjectedMainMenu,
  install,
  restore,
  getStatus
} = require('../lib/injector');
const {
  enableAutoWatch,
  disableAutoWatch,
  getAutoWatchStatus
} = require('../lib/auto-watch');

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

async function createSyntheticAsar(tmpRoot, overrides = {}) {
  const srcDir = path.join(tmpRoot, 'src-' + Math.random().toString(36).slice(2, 8));
  fs.mkdirSync(path.join(srcDir, 'dist'), { recursive: true });

  fs.writeFileSync(
    path.join(srcDir, 'package.json'),
    JSON.stringify({ name: 'antigravity', version: overrides.version || '2.34.0' }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(srcDir, 'dist', 'utils.js'),
    overrides.utilsJs || '"use strict";\nfunction loadHubWindowUrl(win, url) { return win.loadURL(url); }\nmodule.exports = { loadHubWindowUrl };\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(srcDir, 'dist', 'main.js'),
    overrides.mainJs || '"use strict";\nconsole.log("main ready");\n',
    'utf8'
  );
  if (overrides.omitPreload !== true) {
    fs.writeFileSync(
      path.join(srcDir, 'dist', 'preload.js'),
      overrides.preloadJs || '"use strict";\nconst electron_1 = { contextBridge: { exposeInMainWorld() {} } };\nconsole.log("preload ready");\n',
      'utf8'
    );
  }
  fs.writeFileSync(path.join(srcDir, 'dist', 'asset.bin'), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));

  const outAsar = path.join(tmpRoot, 'app.asar');
  await asar.createPackage(srcDir, outAsar);
  return outAsar;
}

test('install, idempotent reinstall, and lossless backup restore preserve untouched files', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-test-'));
  const stateDir = path.join(tmp, 'state');
  try {
    const targetAsar = await createSyntheticAsar(tmp);
    const originalHash = sha256File(targetAsar);
    const origUtils = asar.extractFile(targetAsar, 'dist/utils.js').toString('utf8');

    // 1. Install
    const res1 = await install({ asarPath: targetAsar, stateDir });
    assert.equal(res1.ok, true);
    assert.equal(res1.antigravityVersion, '2.34.0');
    assert.ok(fs.existsSync(res1.backupPath));
    assert.equal(sha256File(res1.backupPath), originalHash);
    assert.equal(asar.extractFile(targetAsar, 'dist/utils.js').toString('utf8'), origUtils);

    const status1 = getStatus({ asarPath: targetAsar, stateDir });
    assert.equal(status1.patched, true);
    assert.equal(status1.intentionallyRestored, false);

    // 2. Reinstall with --brand translated (idempotent, no duplicate markers, backup stays clean original)
    const res2 = await install({ asarPath: targetAsar, stateDir, brandTitle: 'translated' });
    assert.equal(res2.ok, true);
    assert.equal(sha256File(res2.backupPath), originalHash);
    const preloadAfter2 = asar.extractFile(targetAsar, 'dist/preload.js').toString('utf8');
    assert.equal(validateSyntax(preloadAfter2, 'dist/preload.js'), true);
    assert.equal(preloadAfter2.split(TAGS.START).length - 1, 1);
    assert.equal(preloadAfter2.split(TAGS.END).length - 1, 1);
    assert.ok(preloadAfter2.includes('"brandTitle":"translated"'));

    // 3. Lossless restore from backup
    const restoreRes = await restore({ asarPath: targetAsar, stateDir });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.mode, 'backup');
    assert.equal(sha256File(targetAsar), originalHash);

    const statusAfterRestore = getStatus({ asarPath: targetAsar, stateDir });
    assert.equal(statusAfterRestore.patched, false);
    assert.equal(statusAfterRestore.intentionallyRestored, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('in-place surgical restore works cleanly when backup file is missing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-inplace-'));
  const stateDir = path.join(tmp, 'state');
  try {
    const targetAsar = await createSyntheticAsar(tmp);
    const res = await install({ asarPath: targetAsar, stateDir });
    fs.unlinkSync(res.backupPath);

    const restoreRes = await restore({ asarPath: targetAsar, stateDir });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.mode, 'in_place_clean');

    const cleanedPreload = asar.extractFile(targetAsar, 'dist/preload.js').toString('utf8');
    assert.equal(validateSyntax(cleanedPreload, 'dist/preload.js'), true);
    assert.equal(cleanedPreload.includes(TAGS.START), false);
    assert.equal(cleanedPreload.includes('preload ready'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('strips legacy Chinese localization block before injecting to prevent double translation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-legacy-'));
  const stateDir = path.join(tmp, 'state');
  try {
    const preloadWithLegacy = `"use strict";
console.log("base preload");
${TAGS.LEGACY_START}
(function(){ console.log("old chinese"); })();
${TAGS.LEGACY_END}
`;
    const targetAsar = await createSyntheticAsar(tmp, { preloadJs: preloadWithLegacy });
    const res = await install({ asarPath: targetAsar, stateDir });
    assert.equal(res.hadLegacyChineseBefore, true);

    const finalPreload = asar.extractFile(targetAsar, 'dist/preload.js').toString('utf8');
    assert.equal(finalPreload.includes(TAGS.LEGACY_START), false);
    assert.equal(finalPreload.includes('old chinese'), false);
    assert.equal(finalPreload.split(TAGS.START).length - 1, 1);
    assert.equal(validateSyntax(finalPreload, 'dist/preload.js'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('injected preload runs inside sandboxed vm context without fs/ipcRenderer and translates confirmation items', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-vm-'));
  const stateDir = path.join(tmp, 'state');
  try {
    const targetAsar = await createSyntheticAsar(tmp);
    await install({ asarPath: targetAsar, stateDir });
    const preloadCode = asar.extractFile(targetAsar, 'dist/preload.js').toString('utf8');

    const fakeWindow = {
      document: null,
      addEventListener() {},
      setTimeout() { return 1; },
      clearTimeout() {}
    };
    const sandbox = {
      window: fakeWindow,
      globalThis: fakeWindow,
      console: { log() {}, warn() {}, error() {} },
      setTimeout() { return 1; },
      clearTimeout() {}
    };
    vm.createContext(sandbox);
    vm.runInContext(preloadCode, sandbox, { filename: 'dist/preload.js' });

    assert.equal(fakeWindow.__AGY_I18N_CONFIG__.enabled, true);
    assert.equal(fakeWindow.__AGY_I18N_CONFIG__.language, 'zh-CN');
    assert.ok(fakeWindow.__AGY_I18N_DATA__.exact);

    const { createI18nEngine } = require('../i18n/i18n-runtime.js');
    const engine = createI18nEngine(fakeWindow.__AGY_I18N_DATA__);
    assert.equal(engine.translate('Allow once'), '允许一次');
    assert.equal(engine.translate('Allow for this conversation'), '本次对话允许');
    assert.equal(engine.translate('Run outside sandbox'), '在沙箱外运行');
    assert.equal(engine.translate('Always allow for this workspace'), '此工作区始终允许');
    assert.equal(
      engine.translate('Always allow "npm test" in this workspace'),
      '在此工作区始终允许 "npm test"'
    );

    // v2.34.0 General Settings screenshot strings
    assert.equal(engine.translate('Interface Layout'), '界面布局');
    assert.equal(engine.translate('Knowledge Work'), '知识工作');
    assert.equal(engine.translate('Software Engineering'), '软件工程');
    assert.equal(
      engine.translate('Configure what the agent can do in local and remote conversations.'),
      '配置智能体在本地和远程对话中可以执行的操作。'
    );
    assert.equal(engine.translate('This computer'), '本机');
    assert.equal(engine.translate('Remote'), '远程');
    assert.equal(engine.translate('Controls permissions for remote conversations.'), '控制远程对话中的权限。');
    assert.equal(engine.translate('Input Box'), '输入框');
    assert.equal(engine.translate('Queued messages'), '排队消息');
    assert.equal(engine.translate('Choose which key sends a message in the chat composer.'), '选择在对话输入框中发送消息的快捷键。');
    assert.equal(engine.translate('Voice mode'), '语音模式');
    assert.equal(engine.translate('Voice'), '语音');
    assert.equal(engine.translate('The voice used in Voice mode. Powered by Gemini Live.'), '语音模式使用的声音，由 Gemini Live 驱动。');
    assert.equal(engine.translate('Not set'), '未设置');
    assert.equal(engine.translate('Change'), '更改');
    assert.equal(engine.translate('Microphone'), '麦克风');
    assert.equal(engine.translate('Input device for voice mode and dictation.'), '用于语音模式和语音输入的麦克风设备。');
    assert.equal(engine.translate('System default'), '系统默认');
    assert.equal(engine.translate("How loud Antigravity's voice is."), '控制 Antigravity 语音播放的音量大小。');

    // v2.34.0 Orchestrator Settings & Browser Settings screenshot strings
    assert.equal(engine.translate('Orchestrator Settings'), '编排器设置');
    assert.equal(engine.translate('Orchestrator Model'), '编排模型');
    assert.equal(engine.translate('Executor Model'), '执行模型');
    assert.equal(
      engine.translate('Choose the models Orchestrator uses. A larger, smarter orchestrator model with a faster, cheaper executor gives high quality for fewer tokens.'),
      '选择编排器使用的模型。用更强大、更聪明的编排模型搭配更快、更低成本的执行模型，可用更少的 Token 获得高质量结果。'
    );
    assert.equal(
      engine.translate('Carries out the plan: searches, edits, builds, and tests. Pick a faster, cheaper model.'),
      '负责执行计划：搜索、编辑、构建与测试，建议选择速度更快、成本更低的模型。'
    );
    assert.equal(engine.translate('Configure built-in browser, link opening, and browser subagent preferences.'), '配置内置浏览器、链接打开方式以及浏览器子智能体偏好。');
    assert.equal(engine.translate('Built-in Browser'), '内置浏览器');
    assert.equal(engine.translate('Open Links In'), '链接打开方式');
    assert.equal(engine.translate('Choose where links open by default when clicked.'), '选择点击链接时的默认打开位置。');
    assert.equal(engine.translate('External Browser'), '外部浏览器');
    assert.equal(engine.translate('Download Location'), '下载位置');
    assert.equal(engine.translate('Folder where files downloaded in the built-in browser are saved.'), '保存在内置浏览器中下载文件的文件夹。');
    assert.equal(engine.translate('Browsing History'), '浏览历史');
    assert.equal(engine.translate('Clear visited URLs and autocomplete suggestions from the built-in browser.'), '清除内置浏览器中的访问记录与自动补全建议。');
    assert.equal(engine.translate('Browser Subagent'), '浏览器子智能体');
    assert.equal(
      engine.translate('Configure allowed and denied URLs for the browser subagent. It runs in the built-in browser, so no separate browser install is needed.'),
      '配置浏览器子智能体允许和禁止访问的网址。它在内置浏览器中运行，无需单独安装浏览器。'
    );

    // Home greeting variants (named & unnamed)
    assert.equal(engine.translate('Hey Shuo, what should we build today?'), '你好 Shuo，今天想一起做点什么？');
    assert.equal(engine.translate('Hey there, what should we build today?'), '你好，今天想一起做点什么？');
    assert.equal(engine.translate('Welcome back, Shuo. Where should we pick up?'), '欢迎回来，Shuo。我们从哪里继续？');
    assert.equal(engine.translate('Welcome back. Where should we pick up?'), '欢迎回来，我们从哪里继续？');
    assert.equal(engine.translate("Good to see you, Shuo. What's next?"), '很高兴见到你，Shuo。接下来想做什么？');
    assert.equal(engine.translate("Good to see you. What's next?"), '很高兴见到你，接下来想做什么？');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('native menu hook translates macOS menu, tray, and keeps check-for-updates clickable', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-menu-'));
  const stateDir = path.join(tmp, 'state');
  try {
    const targetAsar = await createSyntheticAsar(tmp);
    const res = await install({ asarPath: targetAsar, stateDir });
    assert.equal(res.patchedMainMenu, true);

    const mainCode = asar.extractFile(targetAsar, 'dist/main.js').toString('utf8');
    assert.equal(validateSyntax(mainCode, 'dist/main.js'), true);
    assert.equal(mainCode.split(MENU_TAGS.START).length - 1, 1);

    let updateClicked = false;
    const fakeUpdater = {
      updateActions: {
        'Check for Updates': () => { updateClicked = true; },
        'Restart to Update': () => {}
      }
    };
    let lastAppMenu = null;
    let lastBuiltTemplate = null;
    let lastTrayMenu = null;
    function FakeTray() {}
    FakeTray.prototype.setContextMenu = function(m) { lastTrayMenu = m; };
    const fakeElectron = {
      Menu: {
        setApplicationMenu(m) { lastAppMenu = m; },
        buildFromTemplate(tpl) { lastBuiltTemplate = tpl; return { items: tpl }; }
      },
      Tray: FakeTray
    };
    const sandbox = {
      require(mod) {
        if (mod === 'electron') return fakeElectron;
        if (mod === './updater') return fakeUpdater;
        throw new Error('Unexpected require: ' + mod);
      },
      process: { platform: 'darwin' },
      globalThis: {},
      console: { log() {}, warn() {}, error() {} }
    };
    vm.createContext(sandbox);
    vm.runInContext(mainCode, sandbox, { filename: 'dist/main.js' });

    const appMenu = {
      items: [
        {
          label: 'Antigravity',
          submenu: {
            items: [{ id: 'check-for-updates', label: 'Check for Updates' }]
          }
        },
        {
          label: 'File',
          submenu: {
            items: [{ label: 'New Window' }]
          }
        }
      ]
    };
    fakeElectron.Menu.setApplicationMenu(appMenu);
    assert.equal(lastAppMenu.items[1].label, '文件');
    assert.equal(lastAppMenu.items[1].submenu.items[0].label, '新建窗口');
    const updLabel = lastAppMenu.items[0].submenu.items[0].label;
    assert.equal(updLabel, '检查更新');
    fakeUpdater.updateActions[updLabel]();
    assert.equal(updateClicked, true);

    fakeElectron.Menu.buildFromTemplate([
      { label: 'No agents running' },
      { label: 'Open Antigravity' },
      { label: 'Quit' }
    ]);
    assert.equal(lastBuiltTemplate[0].label, '暂无运行中的智能体');
    assert.equal(lastBuiltTemplate[1].label, '打开 Antigravity');
    assert.equal(lastBuiltTemplate[2].label, '退出');

    const tray = new FakeTray();
    tray.setContextMenu({ items: [{ id: 'running-agents', label: '3 agents running' }] });
    assert.equal(lastTrayMenu.items[0].label, '3 个智能体运行中');

    // In-place cleanup removes main.js menu hook too
    fs.unlinkSync(res.backupPath);
    const restoreRes = await restore({ asarPath: targetAsar, stateDir });
    assert.equal(restoreRes.mode, 'in_place_clean');
    const cleanedMain = asar.extractFile(targetAsar, 'dist/main.js').toString('utf8');
    assert.equal(cleanedMain.includes(MENU_TAGS.START), false);
    assert.equal(validateSyntax(cleanedMain, 'dist/main.js'), true);
    assert.equal(stripInjectedMainMenu(mainCode).includes(MENU_TAGS.START), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rejects ASAR missing dist/preload.js without corrupting archive', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-invalid-'));
  const stateDir = path.join(tmp, 'state');
  try {
    const badAsar = await createSyntheticAsar(tmp, { omitPreload: true });
    const origHash = sha256File(badAsar);
    await assert.rejects(
      () => install({ asarPath: badAsar, stateDir }),
      /dist\/preload\.js/
    );
    assert.equal(sha256File(badAsar), origHash);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cross-platform path discovery and auto-watch dry-run generation for macOS and Windows', async () => {
  const macCandidates = getCandidateAsarPaths({ platform: 'darwin', homeDir: '/Users/alice', env: {} });
  assert.ok(macCandidates.includes('/Applications/Antigravity.app/Contents/Resources/app.asar'));
  assert.ok(!macCandidates.some(p => p.includes('Antigravity IDE.app')));

  const winCandidates = getCandidateAsarPaths({
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    env: { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local', ProgramFiles: 'C:\\Program Files' }
  });
  assert.ok(winCandidates.some(p => p.endsWith(path.join('Programs', 'antigravity', 'resources', 'app.asar'))));

  assert.equal(validateNodeVersion('18.0.0').ok, true);
  assert.equal(validateNodeVersion('22.4.0').ok, true);
  assert.equal(validateNodeVersion('24.14.0').ok, true);
  assert.equal(validateNodeVersion('16.20.0').ok, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-watch-'));
  try {
    const fakeAppAsar = path.join(tmp, 'Antigravity.app', 'Contents', 'Resources', 'app.asar');
    fs.mkdirSync(path.dirname(fakeAppAsar), { recursive: true });
    fs.writeFileSync(fakeAppAsar, 'stub');

    const macRes = enableAutoWatch({
      platform: 'darwin',
      homeDir: tmp,
      stateDir: path.join(tmp, 'state-mac'),
      asarPath: fakeAppAsar,
      pluginDir: path.resolve(__dirname, '..'),
      dryRun: true
    });
    assert.equal(macRes.ok, true);
    assert.ok(fs.existsSync(macRes.plistPath));
    assert.ok(fs.existsSync(macRes.scriptPath));
    const macSh = fs.readFileSync(macRes.scriptPath, 'utf8');
    assert.ok(macSh.includes('BLOCKED_TCC'));
    assert.ok(macSh.includes('--brand'));
    assert.ok(fs.readFileSync(macRes.plistPath, 'utf8').includes('Info.plist'));
    assert.equal(getAutoWatchStatus({ platform: 'darwin', homeDir: tmp, stateDir: path.join(tmp, 'state-mac') }).configured, true);

    disableAutoWatch({ platform: 'darwin', homeDir: tmp, stateDir: path.join(tmp, 'state-mac'), dryRun: true });
    assert.equal(getAutoWatchStatus({ platform: 'darwin', homeDir: tmp, stateDir: path.join(tmp, 'state-mac') }).configured, false);

    const winRes = enableAutoWatch({
      platform: 'win32',
      homeDir: tmp,
      stateDir: path.join(tmp, 'state-win'),
      asarPath: fakeAppAsar,
      pluginDir: path.resolve(__dirname, '..'),
      dryRun: true
    });
    assert.equal(winRes.ok, true);
    assert.equal(winRes.trigger, 'MINUTE(5)');
    assert.ok(fs.existsSync(winRes.scriptPath));
    assert.ok(fs.existsSync(winRes.vbsPath));
    const winPs1 = fs.readFileSync(winRes.scriptPath, 'utf8');
    assert.ok(winPs1.includes('intentionallyRestored'));
    assert.ok(winPs1.includes('-join [Environment]::NewLine'));
    assert.ok(winPs1.includes("ProcessName -ieq 'Antigravity'"));
    assert.ok(winPs1.includes("$ErrorActionPreference = 'Continue'"));
    assert.ok(winPs1.includes('while ($waited -lt 280)'));
    assert.ok(winPs1.includes('.notified-version'));
    const winVbs = fs.readFileSync(winRes.vbsPath, 'utf8');
    assert.ok(winVbs.includes('WScript.Shell'));
    assert.equal(getAutoWatchStatus({ platform: 'win32', homeDir: tmp, stateDir: path.join(tmp, 'state-win') }).configured, true);

    disableAutoWatch({ platform: 'win32', homeDir: tmp, stateDir: path.join(tmp, 'state-win'), dryRun: true });
    assert.equal(getAutoWatchStatus({ platform: 'win32', homeDir: tmp, stateDir: path.join(tmp, 'state-win') }).configured, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('lockfile is stored in stateDir/locks instead of app installation directory', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-lock-'));
  const stateDir = path.join(tmp, 'state');
  try {
    const targetAsar = await createSyntheticAsar(tmp);
    await install({ asarPath: targetAsar, stateDir });
    assert.equal(fs.existsSync(`${targetAsar}.zh-cn.lock`), false);
    assert.ok(fs.existsSync(path.join(stateDir, 'locks')));
    assert.equal(fs.readdirSync(path.join(stateDir, 'locks')).length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cli.js --json outputs pure valid JSON for check, install, status, and restore', async () => {
  const { execFileSync } = require('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-cli-'));
  const stateDir = path.join(tmp, 'state');
  try {
    const targetAsar = await createSyntheticAsar(tmp);
    const cliPath = path.resolve(__dirname, '..', 'cli.js');
    const env = Object.assign({}, process.env, { AG_ZH_STATE_DIR: stateDir });

    const runJson = (args) => JSON.parse(
      execFileSync(process.execPath, [cliPath, ...args, '--path', targetAsar, '--json'], { env, encoding: 'utf8' })
    );

    const checkOut = runJson(['check']);
    assert.equal(checkOut.ok, true);

    const installOut = runJson(['install']);
    assert.equal(installOut.ok, true);
    assert.equal(installOut.patchedMainMenu, true);

    const statusOut = runJson(['status']);
    assert.equal(statusOut.patched, true);
    assert.equal(statusOut.patchedMainMenu, true);

    const restoreOut = runJson(['restore']);
    assert.equal(restoreOut.ok, true);
    assert.equal(restoreOut.mode, 'backup');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stripInjectedChinese handles CRLF and preserves surrounding code cleanly', () => {
  const input = `const a = 1;\r\n${TAGS.START}\r\nconsole.log("x");\r\n${TAGS.END}\r\nconst b = 2;\r\n`;
  const out = stripInjectedChinese(input);
  assert.equal(out.includes(TAGS.START), false);
  assert.ok(out.includes('const a = 1;'));
  assert.ok(out.includes('const b = 2;'));
  assert.equal(validateSyntax(out, 'test.js'), true);
});

test('asar.computeHeaderSha256 matches exact bytes [16..16+jsonSize)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-hdr-'));
  try {
    const archivePath = await createSyntheticAsar(tmp);
    const fd = fs.openSync(archivePath, 'r');
    let expected;
    try {
      const pre = Buffer.alloc(16);
      fs.readSync(fd, pre, 0, 16, 0);
      const jsonSize = pre.readUInt32LE(12);
      const jsonBuf = Buffer.alloc(jsonSize);
      fs.readSync(fd, jsonBuf, 0, jsonSize, 16);
      expected = crypto.createHash('sha256').update(jsonBuf).digest('hex');
    } finally {
      fs.closeSync(fd);
    }
    assert.equal(asar.computeHeaderSha256(archivePath), expected);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('mock macOS .app bundle syncs Info.plist hash, resigns without --deep, rolls back on codesign failure, and restores', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-macbundle-'));
  const stateDir = path.join(tmp, 'state');
  try {
    const appDir = path.join(tmp, 'MockAntigravity.app');
    const resourcesDir = path.join(appDir, 'Contents', 'Resources');
    fs.mkdirSync(resourcesDir, { recursive: true });

    const createdAsar = await createSyntheticAsar(tmp, { version: '2.38.0' });
    const bundleAsar = path.join(resourcesDir, 'app.asar');
    fs.renameSync(createdAsar, bundleAsar);

    const origHeaderHash = asar.computeHeaderSha256(bundleAsar);
    const origAsarFileHash = sha256File(bundleAsar);

    const infoPlistPath = path.join(appDir, 'Contents', 'Info.plist');
    const initialPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>com.google.antigravity</string>
\t<key>CFBundleShortVersionString</key>
\t<string>2.38.0</string>
\t<key>ElectronAsarIntegrity</key>
\t<dict>
\t\t<key>Resources/app.asar</key>
\t\t<dict>
\t\t\t<key>algorithm</key>
\t\t\t<string>SHA256</string>
\t\t\t<key>hash</key>
\t\t\t<string>${origHeaderHash}</string>
\t\t</dict>
\t</dict>
</dict>
</plist>
`;
    fs.writeFileSync(infoPlistPath, initialPlist, 'utf8');
    const origPlistFileHash = sha256File(infoPlistPath);

    const calls = [];
    const mockPlistStore = { hash: origHeaderHash };
    const makeMockExec = ({ failSign = false, verifyValidBeforeSign = true } = {}) => {
      let resignedInThisMock = false;
      return (bin, args, opts) => {
        calls.push([bin, args]);
        if (bin === macosBundle.PLIST_BUDDY_BIN || bin.endsWith('PlistBuddy')) {
          if (process.platform === 'darwin' && fs.existsSync('/usr/libexec/PlistBuddy')) {
            return execFileSync(bin, args, opts);
          }
          const cmd = args[1] || '';
          if (cmd.startsWith('Print ')) return mockPlistStore.hash + '\n';
          if (cmd.startsWith('Set ')) {
            mockPlistStore.hash = cmd.split(' ').pop();
            return '';
          }
        }
        if (bin === 'codesign') {
          if (args.includes('-d') && args.includes('--entitlements')) {
            return '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>\n';
          }
          if (args.includes('--force') && args.includes('--sign')) {
            if (args.includes('--deep')) {
              throw new Error('Must NOT pass --deep');
            }
            if (failSign) {
              throw new Error('simulated codesign failure');
            }
            resignedInThisMock = true;
            return '';
          }
          if (args.includes('--verify')) {
            if (!verifyValidBeforeSign && !resignedInThisMock) throw new Error('invalid sig');
            return '';
          }
        }
        throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`);
      };
    };

    // 1. Failing codesign triggers automatic rollback of both app.asar and Info.plist
    await assert.rejects(
      () => install({
        asarPath: bundleAsar,
        stateDir,
        platform: 'darwin',
        execFileSync: makeMockExec({ failSign: true })
      }),
      /自动回滚原文件/
    );
    assert.equal(sha256File(bundleAsar), origAsarFileHash);
    assert.equal(sha256File(infoPlistPath), origPlistFileHash);

    // 2. Successful install updates Info.plist hash, backs up original Info.plist, and signs without --deep
    calls.length = 0;
    const res = await install({
      asarPath: bundleAsar,
      stateDir,
      platform: 'darwin',
      execFileSync: makeMockExec({ failSign: false })
    });
    assert.equal(res.ok, true);
    assert.equal(res.macosBundle.applicable, true);
    assert.equal(res.macosBundle.infoPlistUpdated, true);
    assert.equal(res.macosBundle.resigned, true);
    assert.equal(res.macosBundle.preservedEntitlements, true);
    assert.ok(fs.existsSync(res.infoPlistBackupPath));
    assert.equal(sha256File(res.infoPlistBackupPath), origPlistFileHash);

    const updatedHash = asar.computeHeaderSha256(bundleAsar);
    assert.equal(res.macosBundle.headerSha256, updatedHash);
    if (process.platform === 'darwin') {
      assert.equal(macosBundle.readInfoPlistAsarHash(infoPlistPath).hash, updatedHash);
    }

    const signCall = calls.find(([bin, args]) => bin === 'codesign' && args.includes('--sign'));
    assert.ok(signCall);
    assert.equal(signCall[1].includes('--deep'), false);
    assert.ok(signCall[1].includes('--entitlements'));

    const verifyCall = calls.find(([bin, args]) => bin === 'codesign' && args.includes('--verify'));
    assert.ok(verifyCall);

    // 3. Restore cleanly restores both app.asar and Info.plist
    const restoreRes = await restore({
      asarPath: bundleAsar,
      stateDir,
      platform: 'darwin',
      execFileSync: makeMockExec({ verifyValidBeforeSign: false })
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.mode, 'backup');
    assert.equal(sha256File(bundleAsar), origAsarFileHash);
    assert.equal(sha256File(infoPlistPath), origPlistFileHash);
    assert.equal(restoreRes.macosBundle.infoPlistRestored, true);
    assert.equal(restoreRes.macosBundle.resigned, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install --menu-only patches only dist/main.js and leaves dist/preload.js byte-identical', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-menuonly-'));
  const stateDir = path.join(tmp, 'state');
  try {
    const targetAsar = await createSyntheticAsar(tmp);
    const origPreloadBuf = asar.extractFile(targetAsar, 'dist/preload.js');

    const res = await install({ asarPath: targetAsar, stateDir, mode: 'menu-only', noResign: true });
    assert.equal(res.ok, true);
    assert.equal(res.installMode, 'menu-only');
    assert.equal(res.patchedPreload, false);
    assert.equal(res.patchedMainMenu, true);

    const afterPreloadBuf = asar.extractFile(targetAsar, 'dist/preload.js');
    assert.equal(origPreloadBuf.equals(afterPreloadBuf), true);

    const mainCode = asar.extractFile(targetAsar, 'dist/main.js').toString('utf8');
    assert.ok(mainCode.includes(MENU_TAGS.START));

    const status = getStatus({ asarPath: targetAsar, stateDir });
    assert.equal(status.installMode, 'menu-only');
    assert.equal(status.patched, false);
    assert.equal(status.patchedMainMenu, true);
    assert.equal(status.isInstalled, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('i18n-runtime cooperates with agy-powertools (yields on non-en, resumes on en, skips PT containers)', () => {
  const runtimePath = path.resolve(__dirname, '..', 'i18n', 'i18n-runtime.js');
  const runtimeCode = fs.readFileSync(runtimePath, 'utf8');

  function makeNode(nodeType, valOrTag, extra = {}) {
    const node = {
      nodeType,
      childNodes: [],
      parentElement: null,
      parentNode: null,
      hasAttribute(k) { return Boolean(this._attrs && Object.prototype.hasOwnProperty.call(this._attrs, k)); },
      getAttribute(k) { return this._attrs && this._attrs[k] !== undefined ? this._attrs[k] : null; },
      setAttribute(k, v) { if (!this._attrs) this._attrs = {}; this._attrs[k] = String(v); },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel.includes('#agy-powertools-') && typeof cur.id === 'string' && cur.id.startsWith('agy-powertools-')) return cur;
          if (sel.includes('[data-agy-powertools]') && cur.hasAttribute('data-agy-powertools')) return cur;
          if (sel.includes('main') && (cur.tagName === 'MAIN' || cur.getAttribute('role') === 'main')) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      matches(sel) {
        if (sel.includes('.powertools-panel') && typeof this.className === 'string' && this.className.includes('powertools-panel')) return true;
        return false;
      }
    };
    if (nodeType === 3) {
      node.nodeValue = valOrTag;
    } else {
      node.tagName = valOrTag;
      node._attrs = extra.attrs || {};
      node.id = extra.id || '';
      node.className = extra.className || '';
      node.attributes = Object.keys(node._attrs).map((name) => ({ name, value: node._attrs[name] }));
    }
    return node;
  }

  function appendChild(parent, child) {
    child.parentElement = parent;
    child.parentNode = parent;
    if (!parent.firstChild) parent.firstChild = child;
    const prev = parent.childNodes[parent.childNodes.length - 1];
    if (prev) prev.nextSibling = child;
    parent.childNodes.push(child);
    return child;
  }

  // Case A: PowerTools active with zh-CN -> yields immediately and leaves DOM untranslated; switching to 'en' resumes
  const docElA = makeNode(1, 'HTML');
  const bodyA = appendChild(docElA, makeNode(1, 'BODY'));
  const btnA = appendChild(bodyA, makeNode(1, 'BUTTON'));
  const textA = appendChild(btnA, makeNode(3, 'Settings'));

  const ptPanel = appendChild(bodyA, makeNode(1, 'DIV', { id: 'agy-powertools-panel' }));
  const ptPanelText = appendChild(ptPanel, makeNode(3, 'Settings'));

  const ptOrigBtn = appendChild(bodyA, makeNode(1, 'BUTTON', { attrs: { 'data-agy-original-aria-label': 'Settings' } }));
  const ptOrigBtnText = appendChild(ptOrigBtn, makeNode(3, 'Settings'));

  const fakeWinA = {
    document: { documentElement: docElA, body: bodyA, readyState: 'complete' },
    location: { pathname: '/workbench' },
    __AGY_I18N_CONFIG__: { enabled: true, language: 'zh-CN', brandTitle: 'english' },
    __AGY_I18N_DATA__: { exact: { Settings: '设置' }, patterns: [] },
    __agyLocalization: { language: 'zh-CN' },
    addEventListener() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    setInterval() { return 1; }
  };
  const infoLogs = [];
  const sandboxA = {
    window: fakeWinA,
    globalThis: fakeWinA,
    document: fakeWinA.document,
    location: fakeWinA.location,
    console: { log() {}, warn() {}, error() {}, info(msg) { infoLogs.push(msg); } },
    setTimeout() { return 1; },
    clearTimeout() {},
    setInterval() { return 1; }
  };
  vm.createContext(sandboxA);
  vm.runInContext(runtimeCode, sandboxA, { filename: 'i18n-runtime.js' });

  assert.equal(fakeWinA.__AGY_IS_POWERTOOLS_ACTIVE__(), true);
  assert.equal(textA.nodeValue, 'Settings');
  assert.ok(infoLogs.some((m) => m.includes('agy-powertools')));

  // Switch PowerTools language back to 'en' and sync -> resumes translation, but still skips PowerTools elements
  fakeWinA.__agyLocalization.language = 'en';
  assert.equal(fakeWinA.__AGY_IS_POWERTOOLS_ACTIVE__(), false);
  fakeWinA.__AGY_SYNC_POWERTOOLS__(true);
  assert.equal(textA.nodeValue, '设置');
  assert.equal(ptPanelText.nodeValue, 'Settings');
  assert.equal(ptOrigBtnText.nodeValue, 'Settings');

  // Case B: /powertools route skips <main> while translating non-main siblings
  fakeWinA.location.pathname = '/powertools';
  const mainEl = makeNode(1, 'MAIN');
  const mainBtn = appendChild(mainEl, makeNode(1, 'BUTTON'));
  assert.equal(fakeWinA.__AGY_SHOULD_IGNORE_EL__(mainBtn), true);
  assert.equal(fakeWinA.__AGY_SHOULD_IGNORE_EL__(btnA), false);
});

test('paths.js ignores agy-powertools launcher shell and detects agy-powertools plugin', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-ptpath-'));
  try {
    const launcherApp = path.join(tmp, 'Applications', 'Antigravity (PowerTools).app');
    const launcherAsar = path.join(launcherApp, 'Contents', 'Resources', 'app.asar');
    fs.mkdirSync(path.dirname(launcherAsar), { recursive: true });
    fs.writeFileSync(launcherAsar, 'launcher-stub');
    fs.writeFileSync(
      path.join(launcherApp, 'Contents', 'Info.plist'),
      `<plist><dict><key>CFBundleIdentifier</key><string>${POWERTOOLS_LAUNCHER_BUNDLE_ID}</string></dict></plist>`,
      'utf8'
    );

    assert.equal(isPowerToolsLauncherApp(launcherAsar), true);
    assert.throws(
      () => findAsarPath(launcherApp),
      /启动器壳应用/
    );

    const mockPluginJson = path.join(tmp, '.gemini', 'config', 'plugins', 'agy-powertools', 'plugin.json');
    fs.mkdirSync(path.dirname(mockPluginJson), { recursive: true });
    fs.writeFileSync(mockPluginJson, JSON.stringify({ name: 'agy-powertools', version: '2.0.0' }), 'utf8');
    const detected = detectPowerToolsPlugin({ homeDir: tmp });
    assert.equal(detected.installed, true);
    assert.equal(detected.version, '2.0.0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('auto-watch macOS script guards unopened quarantine, waits on running app, and exits 0 on BLOCKED_TCC', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zhcn-macwatch-'));
  try {
    const fakeAsar = path.join(tmp, 'Antigravity.app', 'Contents', 'Resources', 'app.asar');
    fs.mkdirSync(path.dirname(fakeAsar), { recursive: true });
    fs.writeFileSync(fakeAsar, 'stub');

    const macRes = enableAutoWatch({
      platform: 'darwin',
      homeDir: tmp,
      stateDir: path.join(tmp, 'state-mac'),
      asarPath: fakeAsar,
      pluginDir: path.resolve(__dirname, '..'),
      dryRun: true
    });
    const sh = fs.readFileSync(macRes.scriptPath, 'utf8');
    assert.ok(sh.includes('SKIP_QUARANTINE'));
    assert.ok(sh.includes('0x0040'));
    assert.ok(sh.includes('pgrep -f'));
    assert.ok(sh.includes('TCC_NOTIFIED_FILE'));
    assert.ok(sh.includes('--menu-only'));

    // Verify bash syntax cleanly parses generated script
    execFileSync('bash', ['-n', macRes.scriptPath], { stdio: 'pipe' });

    // Confirm BLOCKED_TCC branch exits 0 instead of 1
    const blockMatch = sh.match(/BLOCKED_TCC:[\s\S]*?exit (\d+)/);
    assert.ok(blockMatch);
    assert.equal(blockMatch[1], '0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
