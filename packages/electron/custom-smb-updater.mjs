import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CUSTOM_UPDATER_CONFIG_FILE = 'custom-updater.json';
const CUSTOM_INSTALLER_FILENAME = 'openchamber-custom-setup.exe';
const CUSTOM_STAMP_FILENAME = 'version.txt';
const LOCAL_STAMP_FILENAME = 'custom-build.txt';
const PROGRESS_THROTTLE_MS = 100;

export const parseStampText = (text) => {
  const result = {};
  if (typeof text !== 'string') return result;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!key) continue;
    result[key] = key === 'sha256' ? value.toLowerCase() : value;
  }
  return result;
};

export const resolveCustomSmbUpdaterConfig = ({
  platform = process.platform,
  resourcesPath = process.resourcesPath,
  env = process.env,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) => {
  const envShare = typeof env?.OPENCHAMBER_CUSTOM_UPDATE_SHARE === 'string'
    ? env.OPENCHAMBER_CUSTOM_UPDATE_SHARE.trim()
    : '';
  if (envShare) {
    return {
      productName: 'OpenChamber Custom',
      sharePaths: [envShare],
    };
  }
  if (platform !== 'win32' || typeof resourcesPath !== 'string' || !resourcesPath.trim()) {
    return null;
  }
  const configPath = path.join(resourcesPath, CUSTOM_UPDATER_CONFIG_FILE);
  if (!existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sharePaths)) {
      return null;
    }
    const sharePaths = [];
    const seen = new Set();
    for (const candidate of parsed.sharePaths) {
      if (typeof candidate !== 'string') continue;
      const trimmed = candidate.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      sharePaths.push(trimmed);
    }
    if (sharePaths.length === 0) return null;
    const productName = typeof parsed.productName === 'string' && parsed.productName.trim()
      ? parsed.productName.trim()
      : 'OpenChamber Custom';
    return { productName, sharePaths };
  } catch {
    return null;
  }
};

export const resolveLocalCustomBuildStampPath = ({ homedir = os.homedir() } = {}) => (
  path.join(homedir, '.config', 'openchamber', LOCAL_STAMP_FILENAME)
);

export const formatCustomBuildVersion = (stamp, fallbackVersion) => {
  const base = (typeof stamp?.version === 'string' && stamp.version.trim())
    || (typeof fallbackVersion === 'string' && fallbackVersion.trim())
    || 'unknown';
  const built = typeof stamp?.built === 'string' ? stamp.built.trim() : '';
  if (built) return `${base} (${built})`;
  const sha = typeof stamp?.sha256 === 'string' ? stamp.sha256.trim() : '';
  if (sha) return `${base} (${sha.slice(0, 8)})`;
  return base;
};

const isSameCustomBuild = (shareStamp, localStamp) => {
  if (shareStamp.sha256 && localStamp.sha256) {
    return shareStamp.sha256 === localStamp.sha256;
  }
  if (!shareStamp.sha256) {
    return Boolean(
      shareStamp.version
      && shareStamp.built
      && shareStamp.version === localStamp.version
      && shareStamp.built === localStamp.built
    );
  }
  return false;
};

export const checkForCustomSmbUpdate = async ({
  config,
  currentVersion,
  pendingUpdate = null,
  localStampPath = resolveLocalCustomBuildStampPath(),
  fsp = fs.promises,
  existsSync = fs.existsSync,
} = {}) => {
  const sharePaths = Array.isArray(config?.sharePaths) ? config.sharePaths : [];
  let shareDir = null;
  let versionFilePath = null;
  let setupPath = null;

  for (const candidate of sharePaths) {
    const versionCandidate = path.join(candidate, CUSTOM_STAMP_FILENAME);
    const setupCandidate = path.join(candidate, CUSTOM_INSTALLER_FILENAME);
    try {
      await Promise.all([
        fsp.access(versionCandidate, fs.constants.R_OK),
        fsp.access(setupCandidate, fs.constants.R_OK),
      ]);
      shareDir = candidate;
      versionFilePath = versionCandidate;
      setupPath = setupCandidate;
      break;
    } catch {
    }
  }

  if (!shareDir || !versionFilePath || !setupPath) {
    throw new Error('Unable to check for updates (custom update share unreachable)');
  }

  const shareStampText = await fsp.readFile(versionFilePath, 'utf8');
  const shareStamp = parseStampText(shareStampText);

  let localStamp = {};
  try {
    const localText = await fsp.readFile(localStampPath, 'utf8');
    localStamp = parseStampText(localText);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const available = !isSameCustomBuild(shareStamp, localStamp);
  const installedVersionLabel = (localStamp.built || localStamp.sha256)
    ? formatCustomBuildVersion(localStamp, currentVersion)
    : currentVersion;
  const nextVersion = available
    ? formatCustomBuildVersion(shareStamp, currentVersion)
    : installedVersionLabel;

  const shareSha = shareStamp.sha256 || '';
  const preserveDownloaded = Boolean(
    available
    && pendingUpdate?.customSmb === true
    && pendingUpdate.downloaded === true
    && pendingUpdate.version === nextVersion
    && pendingUpdate.sha256 === shareSha
    && typeof pendingUpdate.stagedSetupPath === 'string'
    && existsSync(pendingUpdate.stagedSetupPath)
  );

  const body = available
    ? [
        'Custom desktop build available on the local network share.',
        '',
        `- **Share:** \`${shareDir}\``,
        ...(shareStamp.built ? [`- **Built:** ${shareStamp.built}`] : []),
        ...(shareSha ? [`- **SHA-256:** \`${shareSha.slice(0, 12)}\``] : []),
      ].join('\n')
    : null;

  const nextPendingUpdate = available
    ? {
        ...(preserveDownloaded ? pendingUpdate : {}),
        customSmb: true,
        version: nextVersion,
        sha256: shareSha,
        built: shareStamp.built || '',
        shareDir,
        setupPath,
        versionFilePath,
        localStampPath,
        stampContent: shareStampText,
        downgrade: false,
      }
    : null;

  return {
    available,
    currentVersion: installedVersionLabel,
    nextVersion,
    body,
    date: shareStamp.built || null,
    pendingUpdate: nextPendingUpdate,
  };
};

const copyWithHashAndProgress = ({
  sourcePath,
  destPath,
  total,
  fsModule,
  onProgress,
}) => new Promise((resolve, reject) => {
  const hash = crypto.createHash('sha256');
  const reader = fsModule.createReadStream(sourcePath);
  const writer = fsModule.createWriteStream(destPath);
  let downloaded = 0;
  let lastReportAt = 0;
  let failed = false;

  const fail = (error) => {
    if (failed) return;
    failed = true;
    reader.destroy();
    writer.destroy();
    reject(error);
  };

  reader.on('error', fail);
  writer.on('error', fail);

  reader.on('data', (chunk) => {
    hash.update(chunk);
    downloaded += chunk.length;
    const now = Date.now();
    if (now - lastReportAt >= PROGRESS_THROTTLE_MS || (total > 0 && downloaded >= total)) {
      lastReportAt = now;
      onProgress?.({
        event: 'Progress',
        data: {
          chunkLength: chunk.length,
          downloaded,
          total,
        },
      });
    }
  });

  writer.on('finish', () => {
    if (failed) return;
    resolve(hash.digest('hex').toLowerCase());
  });

  reader.pipe(writer);
});

export const stageCustomSmbUpdate = async ({
  state,
  tempDir = os.tmpdir(),
  onProgress,
  fsModule = fs,
} = {}) => {
  const pendingUpdate = state.pendingUpdate;
  if (!pendingUpdate?.customSmb) {
    throw new Error('No pending custom SMB update');
  }
  if (state.updateDownloadPromise) {
    if (state.updateDownloadVersion !== pendingUpdate.version) {
      throw new Error('Another update download is already in progress. Try again when it finishes.');
    }
    return state.updateDownloadPromise;
  }
  if (pendingUpdate.downloaded && pendingUpdate.stagedSetupPath && fsModule.existsSync(pendingUpdate.stagedSetupPath)) {
    return;
  }

  const runStage = (async () => {
    const stat = await fsModule.promises.stat(pendingUpdate.setupPath);
    const total = Number(stat.size || 0);
    const tag = pendingUpdate.sha256 ? pendingUpdate.sha256.slice(0, 8) : String(Date.now());
    const stagedSetupPath = path.join(tempDir, `openchamber-custom-setup-${tag}.exe`);
    const stagedStampPath = path.join(tempDir, `openchamber-custom-stamp-${tag}.txt`);

    onProgress?.({
      event: 'Started',
      data: { contentLength: total > 0 ? total : null },
    });

    const actualSha = await copyWithHashAndProgress({
      sourcePath: pendingUpdate.setupPath,
      destPath: stagedSetupPath,
      total,
      fsModule,
      onProgress,
    });

    if (pendingUpdate.sha256 && actualSha !== pendingUpdate.sha256) {
      await fsModule.promises.rm(stagedSetupPath, { force: true }).catch(() => {});
      throw new Error('Custom update installer checksum mismatch');
    }

    await fsModule.promises.rm(`${stagedSetupPath}:Zone.Identifier`, { force: true }).catch(() => {});
    await fsModule.promises.writeFile(stagedStampPath, pendingUpdate.stampContent || '', 'utf8');

    if (state.pendingUpdate === pendingUpdate) {
      pendingUpdate.downloaded = true;
      pendingUpdate.stagedSetupPath = stagedSetupPath;
      pendingUpdate.stagedStampPath = stagedStampPath;
    }

    onProgress?.({
      event: 'Finished',
      data: {},
    });
  })();

  state.updateDownloadPromise = runStage;
  state.updateDownloadVersion = pendingUpdate.version;
  try {
    await runStage;
  } finally {
    state.updateDownloadPromise = null;
    state.updateDownloadVersion = null;
  }
};

const escapePowerShellSingleQuoted = (value) => String(value ?? '').replace(/'/g, "''");

export const buildCustomSmbInstallScript = ({
  currentPid,
  stagedSetupPath,
  stagedStampPath,
  localStampPath,
  silent = false,
}) => {
  const escapedSetup = escapePowerShellSingleQuoted(stagedSetupPath);
  const escapedStagedStamp = escapePowerShellSingleQuoted(stagedStampPath || '');
  const escapedLocalStamp = escapePowerShellSingleQuoted(localStampPath || '');
  const pid = Number(currentPid);
  const argClause = silent ? " -ArgumentList '/S'" : '';

  return [
    "$ErrorActionPreference = 'Stop'",
    ...(Number.isInteger(pid) && pid > 0
      ? [
          'for ($i = 0; $i -lt 120; $i++) {',
          `  if (-not (Get-Process -Id ${pid} -ErrorAction SilentlyContinue)) { break }`,
          '  Start-Sleep -Milliseconds 250',
          '}',
        ]
      : []),
    'try {',
    `  Unblock-File -LiteralPath '${escapedSetup}' -ErrorAction SilentlyContinue`,
    `  $proc = Start-Process -FilePath '${escapedSetup}'${argClause} -Wait -PassThru`,
    `  if ($proc.ExitCode -eq 0 -and '${escapedStagedStamp}' -and '${escapedLocalStamp}' -and (Test-Path -LiteralPath '${escapedStagedStamp}')) {`,
    `    $stampDir = Split-Path -Parent '${escapedLocalStamp}'`,
    '    if ($stampDir -and -not (Test-Path -LiteralPath $stampDir)) { New-Item -ItemType Directory -Force -Path $stampDir | Out-Null }',
    `    Copy-Item -LiteralPath '${escapedStagedStamp}' -Destination '${escapedLocalStamp}' -Force`,
    '  }',
    '} finally {',
    `  Remove-Item -LiteralPath '${escapedSetup}' -Force -ErrorAction SilentlyContinue`,
    ...(escapedStagedStamp
      ? [`  Remove-Item -LiteralPath '${escapedStagedStamp}' -Force -ErrorAction SilentlyContinue`]
      : []),
    '}',
  ].join('\n');
};

export const launchCustomSmbInstaller = ({
  pendingUpdate,
  currentPid = process.pid,
  silent = false,
  spawn = childProcess.spawn,
  env = process.env,
  existsSync = fs.existsSync,
  log,
} = {}) => {
  const stagedSetupPath = pendingUpdate?.stagedSetupPath;
  if (typeof stagedSetupPath !== 'string' || !stagedSetupPath || !existsSync(stagedSetupPath)) {
    throw new Error('Staged custom update installer is missing');
  }

  const script = buildCustomSmbInstallScript({
    currentPid,
    stagedSetupPath,
    stagedStampPath: pendingUpdate.stagedStampPath || '',
    localStampPath: pendingUpdate.localStampPath || resolveLocalCustomBuildStampPath(),
    silent,
  });
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const childEnv = { ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: childEnv,
    },
  );
  child.unref?.();

  log?.info?.('[electron] launched custom SMB installer helper', {
    pid: child?.pid ?? null,
    silent,
    version: pendingUpdate.version,
  });
  return true;
};
