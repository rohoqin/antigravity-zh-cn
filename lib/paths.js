'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const POWERTOOLS_LAUNCHER_BUNDLE_ID = 'com.whitebr1ck.agy-powertools.launcher';
const POWERTOOLS_LAUNCHER_MARKER = '.agy-powertools-launcher';

function getCandidateAsarPaths(options = {}) {
  const platform = options.platform || process.platform;
  const home = options.homeDir || os.homedir();
  const env = options.env || process.env;
  const candidates = [];

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    candidates.push(
      path.join(localAppData, 'Programs', 'antigravity', 'resources', 'app.asar'),
      path.join(localAppData, 'Programs', 'Antigravity', 'resources', 'app.asar'),
      path.join(localAppData, 'Programs', 'Google Antigravity', 'resources', 'app.asar'),
      path.join(programFiles, 'Antigravity', 'resources', 'app.asar'),
      path.join(programFiles, 'Google Antigravity', 'resources', 'app.asar'),
      path.join(appData, 'antigravity', 'resources', 'app.asar')
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Antigravity.app/Contents/Resources/app.asar',
      path.join(home, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app.asar'),
      '/Applications/Google Antigravity.app/Contents/Resources/app.asar',
      path.join(home, 'Applications', 'Google Antigravity.app', 'Contents', 'Resources', 'app.asar')
    );
  } else {
    candidates.push(
      '/opt/antigravity/resources/app.asar',
      '/usr/lib/antigravity/resources/app.asar',
      '/usr/share/antigravity/resources/app.asar',
      path.join(home, '.local', 'share', 'antigravity', 'resources', 'app.asar')
    );
  }

  return [...new Set(candidates)];
}

function findAppBundleRoot(targetPath) {
  let cur = path.resolve(String(targetPath || ''));
  for (let i = 0; i < 6; i++) {
    if (cur.toLowerCase().endsWith('.app')) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function isPowerToolsLauncherApp(targetPath, options = {}) {
  if (!targetPath) return false;
  const fsImpl = options.fs || fs;
  const appRoot = findAppBundleRoot(targetPath);
  if (!appRoot) return false;

  if (
    fsImpl.existsSync(path.join(appRoot, 'Contents', POWERTOOLS_LAUNCHER_MARKER)) ||
    fsImpl.existsSync(path.join(appRoot, POWERTOOLS_LAUNCHER_MARKER))
  ) {
    return true;
  }

  const infoPlist = path.join(appRoot, 'Contents', 'Info.plist');
  if (!fsImpl.existsSync(infoPlist)) return false;

  try {
    const raw = fsImpl.readFileSync(infoPlist);
    if (raw.subarray(0, 8).toString('ascii') === 'bplist00') {
      if ((options.platform || process.platform) === 'darwin') {
        try {
          const out = execFileSync(
            '/usr/libexec/PlistBuddy',
            ['-c', 'Print :CFBundleIdentifier', infoPlist],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
          );
          return String(out || '').trim() === POWERTOOLS_LAUNCHER_BUNDLE_ID;
        } catch {
          return false;
        }
      }
      return raw.includes(POWERTOOLS_LAUNCHER_BUNDLE_ID);
    }
    const text = raw.toString('utf8');
    if (text.includes(POWERTOOLS_LAUNCHER_BUNDLE_ID)) {
      return true;
    }
  } catch {}
  return false;
}

function detectPowerToolsPlugin(options = {}) {
  const fsImpl = options.fs || fs;
  const home = options.homeDir || os.homedir();
  const pluginJsonPath = path.join(home, '.gemini', 'config', 'plugins', 'agy-powertools', 'plugin.json');
  if (!fsImpl.existsSync(pluginJsonPath)) {
    return { installed: false, pluginJsonPath, version: null };
  }
  let version = null;
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(pluginJsonPath, 'utf8'));
    if (parsed && parsed.version) version = String(parsed.version);
  } catch {}
  return { installed: true, pluginJsonPath, version };
}

function findAsarPath(customPath = null, options = {}) {
  const fsImpl = options.fs || fs;
  const env = options.env || process.env;
  const explicit = (customPath && String(customPath).trim())
    || (env.AG_ZH_ASAR_PATH ? String(env.AG_ZH_ASAR_PATH).trim() : '');

  if (explicit) {
    const resolved = path.resolve(explicit);
    if (isPowerToolsLauncherApp(resolved, options)) {
      throw new Error('指定的路径是 agy-powertools 启动器壳应用，不是真实的 Antigravity 客户端，请指定 /Applications/Antigravity.app');
    }
    if (fsImpl.existsSync(resolved) && fsImpl.statSync(resolved).isDirectory()) {
      const checks = [
        path.join(resolved, 'Contents', 'Resources', 'app.asar'),
        path.join(resolved, 'resources', 'app.asar'),
        path.join(resolved, 'app.asar')
      ];
      for (const candidate of checks) {
        if (fsImpl.existsSync(candidate)) {
          if (isPowerToolsLauncherApp(candidate, options)) {
            throw new Error('指定的路径是 agy-powertools 启动器壳应用，不是真实的 Antigravity 客户端，请指定 /Applications/Antigravity.app');
          }
          return candidate;
        }
      }
    }
    if (fsImpl.existsSync(resolved) && fsImpl.statSync(resolved).isFile()) {
      return resolved;
    }
    throw new Error(`在指定路径未找到 app.asar: ${explicit}`);
  }

  const candidates = getCandidateAsarPaths(options);
  for (const candidate of candidates) {
    if (fsImpl.existsSync(candidate)) {
      if (isPowerToolsLauncherApp(candidate, options)) {
        continue;
      }
      return candidate;
    }
  }
  throw new Error(
    '未自动检测到 Antigravity 桌面端 (app.asar)。\n'
    + '请确认已安装 Antigravity 2.x 桌面端，或使用 --path "<app.asar 路径>" 手动指定。\n'
    + '（注：Antigravity IDE 请直接在扩展商店安装微软官方 Chinese Language Pack）'
  );
}

function getStateDir(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const home = options.homeDir || os.homedir();
  const fsImpl = options.fs || fs;

  let dir;
  if (options.stateDir && String(options.stateDir).trim()) {
    dir = path.resolve(String(options.stateDir).trim());
  } else if (env.AG_ZH_STATE_DIR && String(env.AG_ZH_STATE_DIR).trim()) {
    dir = path.resolve(String(env.AG_ZH_STATE_DIR).trim());
  } else if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    dir = path.join(base, 'AntigravityZhCN');
  } else if (platform === 'darwin') {
    dir = path.join(home, 'Library', 'Application Support', 'AntigravityZhCN');
  } else {
    const base = env.XDG_STATE_HOME || path.join(home, '.local', 'state');
    dir = path.join(base, 'AntigravityZhCN');
  }

  if (options.ensure !== false) {
    fsImpl.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function validateNodeVersion(versionStr = process.versions.node) {
  const parts = String(versionStr || '0.0.0').split('.').map(n => Number(n) || 0);
  const [major] = parts;
  const ok = major >= 18;
  return { ok, version: versionStr, minRequired: '18.0.0' };
}

module.exports = {
  POWERTOOLS_LAUNCHER_BUNDLE_ID,
  getCandidateAsarPaths,
  findAsarPath,
  getStateDir,
  validateNodeVersion,
  isPowerToolsLauncherApp,
  detectPowerToolsPlugin
};
