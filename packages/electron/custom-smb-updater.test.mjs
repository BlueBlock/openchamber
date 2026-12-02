import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildCustomSmbInstallerArgs,
  checkForCustomSmbUpdate,
  cleanupStagedCustomSmbInstallers,
  formatCustomBuildVersion,
  launchCustomSmbInstaller,
  parseStampText,
  resolveCustomSmbUpdaterConfig,
  stageCustomSmbUpdate,
} from './custom-smb-updater.mjs';
import { installDownloadedDesktopUpdate } from './update-install.mjs';

const noopLog = { info: () => {}, warn: () => {}, error: () => {} };

const createTempDir = async (prefix) => fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex').toLowerCase();

test('parseStampText parses key=value lines and normalizes sha256 to lowercase', () => {
  const stamp = parseStampText([
    '# comment',
    '',
    'product=OpenChamber Custom',
    'version=2.8.2',
    'built=2026-12-02 13:11:34',
    'sha256=AABBCCDD',
  ].join('\r\n'));

  assert.deepEqual(stamp, {
    product: 'OpenChamber Custom',
    version: '2.8.2',
    built: '2026-12-02 13:11:34',
    sha256: 'aabbccdd',
  });
});

test('resolveCustomSmbUpdaterConfig handles platform, config file with built/version, invalid JSON, and env override', async () => {
  const dir = await createTempDir('oc-smb-cfg-');
  try {
    assert.equal(resolveCustomSmbUpdaterConfig({ platform: 'darwin', resourcesPath: dir, env: {} }), null);
    assert.equal(resolveCustomSmbUpdaterConfig({ platform: 'win32', resourcesPath: dir, env: {} }), null);

    await fs.promises.writeFile(path.join(dir, 'custom-updater.json'), '{bad json', 'utf8');
    assert.equal(resolveCustomSmbUpdaterConfig({ platform: 'win32', resourcesPath: dir, env: {} }), null);

    await fs.promises.writeFile(
      path.join(dir, 'custom-updater.json'),
      JSON.stringify({
        productName: 'OpenChamber Custom',
        version: '2.8.2',
        built: '2026-12-02 14:30:00',
        sharePaths: [' \\\\server\\share ', '\\\\server\\share', 'R:\\Custom', ''],
      }),
      'utf8',
    );
    assert.deepEqual(
      resolveCustomSmbUpdaterConfig({ platform: 'win32', resourcesPath: dir, env: {} }),
      {
        productName: 'OpenChamber Custom',
        sharePaths: ['\\\\server\\share', 'R:\\Custom'],
        built: '2026-12-02 14:30:00',
        version: '2.8.2',
      },
    );

    assert.deepEqual(
      resolveCustomSmbUpdaterConfig({
        platform: 'linux',
        resourcesPath: '',
        env: { OPENCHAMBER_CUSTOM_UPDATE_SHARE: '\\\\override\\share' },
      }),
      {
        productName: 'OpenChamber Custom',
        sharePaths: ['\\\\override\\share'],
        built: '',
        version: '',
      },
    );
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('formatCustomBuildVersion formats built timestamp or short sha fallback', () => {
  assert.equal(formatCustomBuildVersion({ version: '2.8.2', built: '2026-12-02 13:11:34' }, '2.8.2'), '2.8.2 (2026-12-02 13:11:34)');
  assert.equal(formatCustomBuildVersion({ version: '2.8.2', sha256: '0123456789abcdef' }, '2.8.2'), '2.8.2 (01234567)');
  assert.equal(formatCustomBuildVersion({}, '2.8.2'), '2.8.2');
});

test('checkForCustomSmbUpdate prefers embedded built timestamp, syncs local stamp when up to date, preserves or drops downloads, and fails cleanly when unreachable', async () => {
  const root = await createTempDir('oc-smb-check-');
  const shareDir = path.join(root, 'share');
  const tempDir = path.join(root, 'tmp');
  const localStampPath = path.join(root, 'cfg', 'custom-build.txt');
  await fs.promises.mkdir(shareDir, { recursive: true });
  await fs.promises.mkdir(tempDir, { recursive: true });

  const installerBytes = Buffer.from('fake-nsis-payload-v1');
  const sha1 = sha256Hex(installerBytes);
  const setupPath = path.join(shareDir, 'openchamber-custom-setup.exe');
  const versionPath = path.join(shareDir, 'version.txt');

  await fs.promises.writeFile(setupPath, installerBytes);
  await fs.promises.writeFile(
    versionPath,
    `product=OpenChamber Custom\r\nversion=2.8.2\r\nbuilt=2026-12-02 13:11:34\r\nsha256=${sha1}\r\n`,
    'utf8',
  );

  const config = {
    productName: 'OpenChamber Custom',
    sharePaths: [path.join(root, 'missing-share'), shareDir],
    built: '2026-12-02 12:43:31',
    version: '2.8.2',
  };

  try {
    const firstCheck = await checkForCustomSmbUpdate({
      config,
      currentVersion: '2.8.2',
      localStampPath,
    });
    assert.equal(firstCheck.available, true);
    assert.equal(firstCheck.currentVersion, '2.8.2 (2026-12-02 12:43:31)');
    assert.equal(firstCheck.nextVersion, '2.8.2 (2026-12-02 13:11:34)');
    assert.equal(firstCheck.pendingUpdate.customSmb, true);
    assert.equal(firstCheck.pendingUpdate.sha256, sha1);
    assert.match(firstCheck.body, /Custom desktop build available/);

    const state = {
      pendingUpdate: firstCheck.pendingUpdate,
      updateDownloadPromise: null,
      updateDownloadVersion: null,
    };
    await stageCustomSmbUpdate({ state, tempDir });
    assert.equal(state.pendingUpdate.downloaded, true);
    const stagedSetup = state.pendingUpdate.stagedSetupPath;
    assert.equal(fs.existsSync(stagedSetup), true);

    const recheckedSame = await checkForCustomSmbUpdate({
      config,
      currentVersion: '2.8.2',
      pendingUpdate: state.pendingUpdate,
      localStampPath,
    });
    assert.equal(recheckedSame.available, true);
    assert.equal(recheckedSame.pendingUpdate.downloaded, true);
    assert.equal(recheckedSame.pendingUpdate.stagedSetupPath, stagedSetup);

    const newerBytes = Buffer.from('fake-nsis-payload-v2');
    const sha2 = sha256Hex(newerBytes);
    await fs.promises.writeFile(setupPath, newerBytes);
    await fs.promises.writeFile(
      versionPath,
      `product=OpenChamber Custom\r\nversion=2.8.3\r\nbuilt=2026-12-02 14:00:00\r\nsha256=${sha2}\r\n`,
      'utf8',
    );
    const recheckedNewer = await checkForCustomSmbUpdate({
      config,
      currentVersion: '2.8.2',
      pendingUpdate: state.pendingUpdate,
      localStampPath,
    });
    assert.equal(recheckedNewer.available, true);
    assert.equal(recheckedNewer.nextVersion, '2.8.3 (2026-12-02 14:00:00)');
    assert.equal(recheckedNewer.pendingUpdate.downloaded, undefined);
    assert.equal(recheckedNewer.pendingUpdate.stagedSetupPath, undefined);

    const upToDate = await checkForCustomSmbUpdate({
      config: { ...config, built: '2026-12-02 14:00:00', version: '2.8.3' },
      currentVersion: '2.8.3',
      pendingUpdate: recheckedNewer.pendingUpdate,
      localStampPath,
    });
    assert.equal(upToDate.available, false);
    assert.equal(upToDate.pendingUpdate, null);
    assert.equal(upToDate.currentVersion, '2.8.3 (2026-12-02 14:00:00)');
    const syncedLocal = await fs.promises.readFile(localStampPath, 'utf8');
    assert.match(syncedLocal, /built=2026-12-02 14:00:00/);

    await assert.rejects(
      checkForCustomSmbUpdate({
        config: { productName: 'OpenChamber Custom', sharePaths: [path.join(root, 'offline')] },
        currentVersion: '2.8.2',
        pendingUpdate: recheckedSame.pendingUpdate,
        localStampPath,
      }),
      /custom update share unreachable/,
    );
    assert.equal(recheckedSame.pendingUpdate.downloaded, true);
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});

test('stageCustomSmbUpdate emits progress events, deduplicates concurrent calls, and rejects checksum mismatches', async () => {
  const root = await createTempDir('oc-smb-stage-');
  const shareDir = path.join(root, 'share');
  const tempDir = path.join(root, 'tmp');
  await fs.promises.mkdir(shareDir, { recursive: true });
  await fs.promises.mkdir(tempDir, { recursive: true });

  const payload = Buffer.alloc(128 * 1024, 0x61);
  const sha = sha256Hex(payload);
  const setupPath = path.join(shareDir, 'openchamber-custom-setup.exe');
  const versionFilePath = path.join(shareDir, 'version.txt');
  const stampContent = `product=OpenChamber Custom\r\nversion=2.8.2\r\nbuilt=2026-12-02 13:11:34\r\nsha256=${sha}\r\n`;
  await fs.promises.writeFile(setupPath, payload);
  await fs.promises.writeFile(versionFilePath, stampContent, 'utf8');

  try {
    const events = [];
    const state = {
      pendingUpdate: {
        customSmb: true,
        version: '2.8.2 (2026-12-02 13:11:34)',
        sha256: sha,
        setupPath,
        versionFilePath,
        localStampPath: path.join(root, 'custom-build.txt'),
        stampContent,
      },
      updateDownloadPromise: null,
      updateDownloadVersion: null,
    };

    const p1 = stageCustomSmbUpdate({ state, tempDir, onProgress: (evt) => events.push(evt) });
    const p2 = stageCustomSmbUpdate({ state, tempDir, onProgress: (evt) => events.push(evt) });
    state.pendingUpdate = { ...state.pendingUpdate, version: '2.8.3 (other)' };
    await assert.rejects(stageCustomSmbUpdate({ state, tempDir }), /already in progress/);
    state.pendingUpdate = {
      customSmb: true,
      version: '2.8.2 (2026-12-02 13:11:34)',
      sha256: sha,
      setupPath,
      versionFilePath,
      localStampPath: path.join(root, 'custom-build.txt'),
      stampContent,
    };
    await Promise.all([p1, p2]);
    assert.equal(events[0].event, 'Started');
    assert.equal(events[0].data.contentLength, payload.length);
    assert.equal(events.some((e) => e.event === 'Progress'), true);
    assert.equal(events.at(-1).event, 'Finished');
    assert.equal(state.updateDownloadPromise, null);
    assert.equal(state.updateDownloadVersion, null);

    const badState = {
      pendingUpdate: {
        customSmb: true,
        version: '2.8.2 (bad)',
        sha256: 'f'.repeat(64),
        setupPath,
        versionFilePath,
        localStampPath: path.join(root, 'custom-build.txt'),
        stampContent,
      },
      updateDownloadPromise: null,
      updateDownloadVersion: null,
    };
    await assert.rejects(stageCustomSmbUpdate({ state: badState, tempDir }), /checksum mismatch/);
    assert.equal(fs.existsSync(path.join(tempDir, 'openchamber-custom-setup-ffffffff.exe')), false);
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});

test('buildCustomSmbInstallerArgs and launchCustomSmbInstaller spawn NSIS exe directly without ELECTRON_RUN_AS_NODE', async () => {
  const root = await createTempDir('oc-smb-launch-');
  const stagedSetupPath = path.join(root, 'openchamber-custom-setup-abc.exe');
  await fs.promises.writeFile(stagedSetupPath, 'exe', 'utf8');

  try {
    assert.deepEqual(buildCustomSmbInstallerArgs({ silent: false, forceRunAfter: true }), ['--updated', '--force-run']);
    assert.deepEqual(buildCustomSmbInstallerArgs({ silent: true, forceRunAfter: false }), ['--updated', '/S']);

    let captured = null;
    let unrefCalled = false;
    const launched = await launchCustomSmbInstaller({
      pendingUpdate: {
        version: '2.8.2 (2026-12-02 13:11:34)',
        stagedSetupPath,
      },
      silent: false,
      forceRunAfter: true,
      env: { PATH: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' },
      log: noopLog,
      spawn: (command, args, options) => {
        captured = { command, args, options };
        const child = new EventEmitter();
        child.pid = 5555;
        child.unref = () => {
          unrefCalled = true;
        };
        queueMicrotask(() => child.emit('spawn'));
        return child;
      },
    });

    assert.equal(launched, true);
    assert.equal(unrefCalled, true);
    assert.equal(captured.command, stagedSetupPath);
    assert.deepEqual(captured.args, ['--updated', '--force-run']);
    assert.equal(captured.options.detached, true);
    assert.equal(captured.options.stdio, 'ignore');
    assert.equal('ELECTRON_RUN_AS_NODE' in captured.options.env, false);

    await assert.rejects(
      launchCustomSmbInstaller({
        pendingUpdate: { version: '2.8.2', stagedSetupPath },
        log: noopLog,
        spawn: () => {
          const child = new EventEmitter();
          queueMicrotask(() => child.emit('error', new Error('EACCES')));
          return child;
        },
      }),
      /EACCES/,
    );
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});

test('cleanupStagedCustomSmbInstallers deletes old staged files and keeps unrelated files', async () => {
  const dir = await createTempDir('oc-smb-cleanup-');
  const staleExe = path.join(dir, 'openchamber-custom-setup-84b23429.exe');
  const staleStamp = path.join(dir, 'openchamber-custom-stamp-84b23429.txt');
  const unrelated = path.join(dir, 'other-file.txt');
  await fs.promises.writeFile(staleExe, 'exe', 'utf8');
  await fs.promises.writeFile(staleStamp, 'txt', 'utf8');
  await fs.promises.writeFile(unrelated, 'keep', 'utf8');

  try {
    await cleanupStagedCustomSmbInstallers({ tempDir: dir });
    assert.equal(fs.existsSync(staleExe), false);
    assert.equal(fs.existsSync(staleStamp), false);
    assert.equal(fs.existsSync(unrelated), true);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('installDownloadedDesktopUpdate hands custom SMB updates to installCustomSmbUpdate after shutdown and quits cleanly', async () => {
  const calls = [];
  const state = {
    pendingUpdate: {
      customSmb: true,
      version: '2.8.2 (2026-12-02 13:11:34)',
      downloaded: true,
      stagedSetupPath: 'C:\\temp\\setup.exe',
    },
    updateInstallPending: false,
    quitRequested: false,
    installingUpdate: false,
  };
  let quitOptions = null;

  await installDownloadedDesktopUpdate({
    state,
    autoUpdater: { on: () => {}, off: () => {} },
    log: noopLog,
    shutdownBackgroundServices: async () => { calls.push('shutdown'); },
    isLinuxPackageInstall: () => false,
    installLinuxPackage: async () => { calls.push('linux'); },
    readLinuxPackageType: () => '',
    performConfirmedQuit: (options) => {
      quitOptions = options;
      calls.push('quit');
    },
    installCustomSmbUpdate: async (pending) => {
      calls.push(`custom:${pending.version}`);
    },
  });

  assert.deepEqual(calls, ['shutdown', 'custom:2.8.2 (2026-12-02 13:11:34)', 'quit']);
  assert.deepEqual(quitOptions, { relaunch: false, installOnQuit: false });
  assert.equal(state.updateInstallPending, false);
});
