'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const asar = require('./asar-engine');

const ELECTRON_FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
const PLIST_BUDDY_BIN = '/usr/libexec/PlistBuddy';

function resolveAppBundleFromAsar(asarPath) {
  if (!asarPath) return null;
  const resolved = path.resolve(String(asarPath));
  if (path.basename(resolved) !== 'app.asar') return null;
  const resourcesDir = path.dirname(resolved);
  if (path.basename(resourcesDir) !== 'Resources') return null;
  const contentsDir = path.dirname(resourcesDir);
  if (path.basename(contentsDir) !== 'Contents') return null;
  const appPath = path.dirname(contentsDir);
  if (!appPath.toLowerCase().endsWith('.app')) return null;

  return {
    appPath,
    contentsDir,
    infoPlistPath: path.join(contentsDir, 'Info.plist'),
    frameworkBinPath: path.join(
      contentsDir,
      'Frameworks',
      'Electron Framework.framework',
      'Versions',
      'A',
      'Electron Framework'
    )
  };
}

function readElectronFuses(appPath) {
  const frameworkBinPath = path.join(
    appPath,
    'Contents',
    'Frameworks',
    'Electron Framework.framework',
    'Versions',
    'A',
    'Electron Framework'
  );
  if (!fs.existsSync(frameworkBinPath)) {
    return {
      found: false,
      enableEmbeddedAsarIntegrityValidation: false,
      onlyLoadAppFromAsar: false
    };
  }
  const buf = fs.readFileSync(frameworkBinPath);
  const sentinel = Buffer.from(ELECTRON_FUSE_SENTINEL);
  const idx = buf.indexOf(sentinel);
  if (idx === -1) {
    return {
      found: false,
      enableEmbeddedAsarIntegrityValidation: false,
      onlyLoadAppFromAsar: false
    };
  }
  const version = buf[idx + sentinel.length];
  const count = buf[idx + sentinel.length + 1];
  const rawFlags = buf.subarray(idx + sentinel.length + 2, idx + sentinel.length + 2 + count).toString('ascii');
  return {
    found: true,
    version,
    count,
    rawFlags,
    enableEmbeddedAsarIntegrityValidation: rawFlags[4] === '1',
    onlyLoadAppFromAsar: rawFlags[5] === '1'
  };
}

function getInfoPlistBackupPath(stateDir, version, targetKey) {
  return path.join(stateDir, 'backups', `Info-${version}-${targetKey}-original.plist`);
}

function readInfoPlistAsarHash(infoPlistPath, execFileSyncImpl = execFileSync) {
  try {
    const out = execFileSyncImpl(
      PLIST_BUDDY_BIN,
      ['-c', 'Print :ElectronAsarIntegrity:Resources/app.asar:hash', infoPlistPath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const hash = String(out || '').trim();
    return { exists: Boolean(hash), hash: hash || null };
  } catch {
    return { exists: false, hash: null };
  }
}

function updateInfoPlistAsarHash(infoPlistPath, newHash, execFileSyncImpl = execFileSync) {
  const before = readInfoPlistAsarHash(infoPlistPath, execFileSyncImpl);
  if (!before.exists) {
    return {
      updated: false,
      hadEntry: false,
      previousHash: null,
      newHash
    };
  }
  execFileSyncImpl(
    PLIST_BUDDY_BIN,
    ['-c', `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${newHash}`, infoPlistPath],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const after = readInfoPlistAsarHash(infoPlistPath, execFileSyncImpl);
  if (!after.exists || after.hash !== newHash) {
    throw new Error(`更新 Info.plist ElectronAsarIntegrity 哈希后核验失败 (expected=${newHash}, actual=${after.hash})`);
  }
  return {
    updated: true,
    hadEntry: true,
    previousHash: before.hash,
    newHash
  };
}

function extractEntitlementsXml(appPath, execFileSyncImpl = execFileSync) {
  try {
    const stdout = execFileSyncImpl(
      'codesign',
      ['-d', '--entitlements', ':-', '--xml', appPath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const xml = String(stdout || '').trim();
    if (xml.includes('<plist') && xml.includes('<dict')) {
      return xml + '\n';
    }
    return null;
  } catch {
    return null;
  }
}

function verifyAppSignature(appPath, execFileSyncImpl = execFileSync) {
  try {
    execFileSyncImpl(
      'codesign',
      ['--verify', '--strict', appPath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return true;
  } catch {
    return false;
  }
}

function resignAppBundle(appPath, options = {}) {
  const execFn = options.execFileSync || execFileSync;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zh-cn-sign-'));
  try {
    const xml = extractEntitlementsXml(appPath, execFn);
    let entitlementsFile = null;
    if (xml) {
      entitlementsFile = path.join(tmpDir, 'entitlements.plist');
      fs.writeFileSync(entitlementsFile, xml, 'utf8');
    }
    const args = ['--force', '--sign', '-'];
    if (entitlementsFile) {
      args.push('--entitlements', entitlementsFile);
    }
    args.push(appPath);
    // 注意：严禁使用 --deep，避免破坏内嵌 Helper 与 language_server 原有签名
    execFn('codesign', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    execFn('codesign', ['--verify', '--strict', appPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return {
      signed: true,
      adHoc: true,
      preservedEntitlements: Boolean(entitlementsFile),
      verified: true
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

function copyFileAtomic(src, dest) {
  const tmp = path.join(path.dirname(dest), `.Info.plist.zhcn.${process.pid}.${Date.now()}.tmp`);
  fs.copyFileSync(src, tmp);
  try {
    fs.renameSync(tmp, dest);
  } catch {
    fs.copyFileSync(tmp, dest);
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function syncIntegrityAndSign(options = {}) {
  const {
    asarPath,
    stateDir,
    version,
    targetKey,
    noResign = false,
    platform = process.platform,
    execFileSync: execFn = execFileSync
  } = options;

  if (platform !== 'darwin') {
    return { applicable: false, reason: 'non_darwin' };
  }
  const bundle = resolveAppBundleFromAsar(asarPath);
  if (!bundle) {
    return { applicable: false, reason: 'not_app_bundle' };
  }
  if (!fs.existsSync(bundle.infoPlistPath)) {
    return { applicable: false, reason: 'no_info_plist' };
  }

  const headerSha256 = asar.computeHeaderSha256(asarPath);
  const fuses = readElectronFuses(bundle.appPath);
  const infoPlistBackupPath = getInfoPlistBackupPath(stateDir, version, targetKey);
  fs.mkdirSync(path.dirname(infoPlistBackupPath), { recursive: true });
  if (!fs.existsSync(infoPlistBackupPath)) {
    fs.copyFileSync(bundle.infoPlistPath, infoPlistBackupPath);
  }

  const plistRes = updateInfoPlistAsarHash(bundle.infoPlistPath, headerSha256, execFn);
  if (fuses.enableEmbeddedAsarIntegrityValidation && !plistRes.updated) {
    throw new Error(
      'Electron Fuse EnableEmbeddedAsarIntegrityValidation 已开启，但未能同步 Info.plist 中的 ElectronAsarIntegrity 哈希，已中止以避免应用无法启动'
    );
  }

  let signRes = null;
  if (!noResign) {
    signRes = resignAppBundle(bundle.appPath, { execFileSync: execFn });
  }

  return {
    applicable: true,
    appPath: bundle.appPath,
    infoPlistPath: bundle.infoPlistPath,
    infoPlistBackupPath,
    headerSha256,
    infoPlistUpdated: plistRes.updated,
    previousHeaderSha256: plistRes.previousHash,
    fuses,
    resigned: !noResign,
    preservedEntitlements: signRes ? signRes.preservedEntitlements : false,
    verified: signRes ? signRes.verified : false
  };
}

function restoreMacBundle(options = {}) {
  const {
    asarPath,
    stateDir,
    version,
    targetKey,
    infoPlistBackupPath,
    restoreMode,
    noResign = false,
    platform = process.platform,
    execFileSync: execFn = execFileSync
  } = options;

  if (platform !== 'darwin') {
    return { applicable: false, reason: 'non_darwin' };
  }
  const bundle = resolveAppBundleFromAsar(asarPath);
  if (!bundle || !fs.existsSync(bundle.infoPlistPath)) {
    return { applicable: false, reason: 'not_app_bundle' };
  }

  const candidateBackup = infoPlistBackupPath || getInfoPlistBackupPath(stateDir, version, targetKey);
  let infoPlistRestored = false;
  if (restoreMode === 'backup' && candidateBackup && fs.existsSync(candidateBackup)) {
    copyFileAtomic(candidateBackup, bundle.infoPlistPath);
    infoPlistRestored = true;
  } else {
    const headerSha256 = asar.computeHeaderSha256(asarPath);
    updateInfoPlistAsarHash(bundle.infoPlistPath, headerSha256, execFn);
  }

  let resigned = false;
  let verified = verifyAppSignature(bundle.appPath, execFn);
  if (!verified && !noResign) {
    const signRes = resignAppBundle(bundle.appPath, { execFileSync: execFn });
    resigned = signRes.signed;
    verified = signRes.verified;
  }

  return {
    applicable: true,
    appPath: bundle.appPath,
    infoPlistPath: bundle.infoPlistPath,
    infoPlistRestored,
    resigned,
    verified
  };
}

module.exports = {
  ELECTRON_FUSE_SENTINEL,
  PLIST_BUDDY_BIN,
  resolveAppBundleFromAsar,
  readElectronFuses,
  getInfoPlistBackupPath,
  readInfoPlistAsarHash,
  updateInfoPlistAsarHash,
  extractEntitlementsXml,
  verifyAppSignature,
  resignAppBundle,
  syncIntegrityAndSign,
  restoreMacBundle
};
