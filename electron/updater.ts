import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { createRequire } from 'module';
import * as https from 'https';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';

const nodeRequire = createRequire(import.meta.url);

let autoUpdater: any = null;
if (process.platform === 'win32') {
  try {
    const pkg = nodeRequire('electron-updater');
    autoUpdater = pkg.autoUpdater || pkg;
    if (autoUpdater) {
      autoUpdater.autoDownload = false;
      autoUpdater.autoInstallOnAppQuit = true;
    }
  } catch (err) {
    console.error('Failed to load electron-updater for Windows:', err);
  }
}

const REPO_OWNER = 'TalibIbrahim';
const REPO_NAME = 'Inventory-Ledger-Management-System';
const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;

let mainWindow: BrowserWindow | null = null;
let downloadedMacDmgPath: string | null = null;
let downloadedMacVersion: string | null = null;
let macInstallStarted = false;
let isChecking = false;
let isDownloading = false;

// Offline / flaky-network errors aren't worth showing — the next periodic check retries.
const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED',
  'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EPIPE', 'ECONNABORTED',
]);

function isNetworkError(err: any): boolean {
  if (NETWORK_ERROR_CODES.has(err?.code)) return true;
  const msg = String(err?.message ?? err ?? '');
  return /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK_CHANGED|ERR_CONNECTION/i.test(msg);
}

function reportError(err: any, fallback: string) {
  if (isNetworkError(err)) {
    console.warn('Update check skipped (network):', err?.message ?? err);
    sendStatus('not-available');
    return;
  }
  sendStatus('error', { message: err?.message || fallback });
}

/**
 * The .app bundle the user is actually running, wherever they put it.
 * Returns null when running from a read-only spot (mounted DMG, App Translocation).
 */
function getRunningAppBundle(): string | null {
  const match = app.getPath('exe').match(/^(.*?\.app)\/Contents\/MacOS\//);
  if (!match) return null;
  const bundle = match[1];
  if (bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')) return null;
  return bundle;
}

/**
 * Compare two semver strings (e.g. "1.0.7" vs "1.0.6")
 * Returns true if vLatest > vCurrent
 */
function isNewerVersion(vLatest: string, vCurrent: string): boolean {
  const cleanL = vLatest.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const cleanC = vCurrent.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const l = cleanL[i] || 0;
    const c = cleanC[i] || 0;
    if (l > c) return true;
    if (l < c) return false;
  }
  return false;
}

/**
 * Initialize auto-updater. Called once when main window is ready.
 */
export function initAutoUpdater(win: BrowserWindow) {
  mainWindow = win;

  // ─── Windows electron-updater event bindings ─────────────────────────
  if (process.platform === 'win32' && autoUpdater) {
    autoUpdater.on('checking-for-update', () => sendStatus('checking'));
    autoUpdater.on('update-available', (info: any) => {
      sendStatus('available', { version: info.version, releaseNotes: info.releaseNotes });
      autoUpdater.downloadUpdate();
    });
    autoUpdater.on('update-not-available', () => sendStatus('not-available'));
    autoUpdater.on('download-progress', (progress) => {
      sendStatus('downloading', {
        percent: Math.round(progress.percent),
        transferred: progress.transferred,
        total: progress.total,
      });
    });
    autoUpdater.on('update-downloaded', (info) => {
      sendStatus('ready', { version: info.version, releaseNotes: info.releaseNotes });
    });
    autoUpdater.on('error', (err) => {
      reportError(err, 'Update check failed');
    });
  }

  // ─── macOS: silently apply a downloaded update whenever the app quits ──
  if (process.platform === 'darwin') {
    app.on('will-quit', () => {
      if (downloadedMacDmgPath && !macInstallStarted) startMacInstall(false);
    });
  }

  // ─── IPC Handlers ───────────────────────────────────────────────────
  ipcMain.handle('updater-check', async () => {
    return checkUpdates();
  });

  ipcMain.handle('updater-install', async () => {
    installUpdate();
  });

  // ─── Startup check (runs 2s after launch) ───────────────────────────
  setTimeout(() => {
    checkUpdates().catch(() => {});
  }, 2000);

  // ─── Periodic check every 25 minutes while app is running ───────────
  setInterval(() => {
    checkUpdates().catch(() => {});
  }, 25 * 60 * 1000);
}

/**
 * Primary check for updates
 */
async function checkUpdates() {
  if (isChecking || isDownloading) return;
  isChecking = true;
  sendStatus('checking');

  if (process.platform === 'win32') {
    if (autoUpdater) {
      try {
        await autoUpdater.checkForUpdates();
      } catch (err: any) {
        reportError(err, 'Update check failed');
      } finally {
        isChecking = false;
      }
    } else {
      isChecking = false;
    }
    return;
  }

  // ─── macOS Custom Updater (handles unsigned builds & DMGs seamlessly) ───
  try {
    const currentVersion = app.getVersion();
    const release = await fetchLatestGitHubRelease();

    if (!release || !release.tag_name) {
      sendStatus('not-available');
      isChecking = false;
      return;
    }

    const latestVersion = release.tag_name.replace(/^v/, '');
    if (!isNewerVersion(latestVersion, currentVersion)) {
      sendStatus('not-available');
      isChecking = false;
      return;
    }

    // Already downloaded this version — it installs on next quit.
    if (downloadedMacVersion === latestVersion && downloadedMacDmgPath && fs.existsSync(downloadedMacDmgPath)) {
      sendStatus('ready', { version: latestVersion, releaseNotes: release.body });
      return;
    }

    // New version found!
    sendStatus('available', {
      version: latestVersion,
      releaseNotes: release.body,
    });

    // Find macOS asset (prefer arm64 if on arm64 mac, else generic dmg)
    const isArm64 = process.arch === 'arm64';
    let asset = release.assets.find((a: any) =>
      isArm64 ? a.name.endsWith('-arm64.dmg') : a.name.endsWith('.dmg') && !a.name.endsWith('-arm64.dmg')
    );
    if (!asset) {
      asset = release.assets.find((a: any) => a.name.endsWith('.dmg'));
    }

    if (!asset) {
      sendStatus('error', { message: `No macOS installer found for v${latestVersion}` });
      isChecking = false;
      return;
    }

    // Begin downloading DMG in background
    isDownloading = true;
    const destPath = path.join(app.getPath('temp'), asset.name);

    await downloadFileWithProgress(
      asset.browser_download_url,
      destPath,
      (percent, transferred, total) => {
        sendStatus('downloading', {
          version: latestVersion,
          percent,
          transferred,
          total,
        });
      }
    );

    isDownloading = false;
    // Only mark as installable once the full file is on disk.
    downloadedMacDmgPath = destPath;
    downloadedMacVersion = latestVersion;
    sendStatus('ready', {
      version: latestVersion,
      releaseNotes: release.body,
    });
  } catch (err: any) {
    isDownloading = false;
    reportError(err, 'Failed to check GitHub releases');
  } finally {
    isChecking = false;
  }
}

/**
 * Install the update and restart
 */
function installUpdate() {
  if (process.platform === 'win32') {
    if (autoUpdater) {
      autoUpdater.quitAndInstall(false, true);
    }
    return;
  }

  if (process.platform === 'darwin' && downloadedMacDmgPath && fs.existsSync(downloadedMacDmgPath)) {
    startMacInstall(true);
    app.quit();
  }
}

/**
 * Spawn a detached script that waits for this app to exit, then swaps the
 * running .app bundle (wherever it lives) for the one in the downloaded DMG.
 * relaunch=false is the silent install-on-quit path: no windows, no prompts.
 */
function startMacInstall(relaunch: boolean) {
  if (!downloadedMacDmgPath || !fs.existsSync(downloadedMacDmgPath)) return;
  macInstallStarted = true;

  const targetApp = getRunningAppBundle() ?? '/Applications/Axiom Stock Ledger.app';
  const scriptPath = path.join(app.getPath('temp'), 'axiom_apply_update.sh');
  const scriptContent = `#!/bin/bash
# Wait (max ~30s) for the running app to fully quit — it flushes cloud sync first.
for i in $(seq 1 60); do
  kill -0 ${process.pid} 2>/dev/null || break
  sleep 0.5
done
sleep 0.5
DMG_PATH=${JSON.stringify(downloadedMacDmgPath)}
TARGET_APP=${JSON.stringify(targetApp)}
RELAUNCH=${relaunch ? 1 : 0}
TARGET_DIR=$(dirname "$TARGET_APP")
STAGED="$TARGET_DIR/.axiom_update_$$.app"
BACKUP="$TARGET_DIR/.axiom_old_$$.app"
MOUNT_DIR=$(mktemp -d /tmp/axiom_mount_XXXXXX)
INSTALLED=0

if hdiutil attach "$DMG_PATH" -mountpoint "$MOUNT_DIR" -nobrowse -noautoopen -quiet; then
  SOURCE_APP=$(find "$MOUNT_DIR" -maxdepth 1 -name "*.app" | head -n 1)
  # Copy next to the old app first, so a failed copy never leaves the user without an app.
  if [ -n "$SOURCE_APP" ] && ditto "$SOURCE_APP" "$STAGED" 2>/dev/null; then
    xattr -rd com.apple.quarantine "$STAGED" 2>/dev/null || true
    if [ ! -e "$TARGET_APP" ] || mv "$TARGET_APP" "$BACKUP" 2>/dev/null; then
      if mv "$STAGED" "$TARGET_APP" 2>/dev/null; then
        rm -rf "$BACKUP"
        INSTALLED=1
      else
        mv "$BACKUP" "$TARGET_APP" 2>/dev/null || true
      fi
    fi
  fi
  rm -rf "$STAGED" 2>/dev/null || true
  hdiutil detach "$MOUNT_DIR" -quiet 2>/dev/null || hdiutil detach "$MOUNT_DIR" -force -quiet 2>/dev/null || true
  rm -rf "$MOUNT_DIR"
fi

if [ "$INSTALLED" = 1 ]; then
  rm -f "$DMG_PATH"
  [ "$RELAUNCH" = 1 ] && open "$TARGET_APP"
  exit 0
fi

# Couldn't replace in place (e.g. no write access to that folder).
# Clicked "Restart To Update": fall back to the DMG for drag & drop.
# Silent quit: do nothing — the old app stays and the next launch retries.
[ "$RELAUNCH" = 1 ] && open "$DMG_PATH"
exit 0
`;

  try {
    fs.writeFileSync(scriptPath, scriptContent, { mode: 0o755 });
    const child = spawn('/bin/bash', [scriptPath], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {
    // If executing script fails, open DMG file for the user
    if (relaunch) shell.openPath(downloadedMacDmgPath);
  }
}

/**
 * Fetch latest release from GitHub API
 */
function fetchLatestGitHubRelease(): Promise<any> {
  return new Promise((resolve, reject) => {
    const url = new URL(GITHUB_LATEST_RELEASE_API);
    const options = {
      hostname: url.hostname,
      path: url.pathname + url.search,
      headers: {
        'User-Agent': 'Axiom-Stock-Ledger-Updater',
        Accept: 'application/vnd.github.v3+json',
      },
    };

    const req = https
      .get(options, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          // Handle redirect
          res.resume();
          https.get(res.headers.location, { headers: options.headers }, (redirectRes) => {
            let data = '';
            redirectRes.on('data', (chunk) => (data += chunk));
            redirectRes.on('end', () => {
              try {
                resolve(JSON.parse(data));
              } catch (e) {
                reject(e);
              }
            });
          }).on('error', reject);
          return;
        }

        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on('error', reject);
    // Never hang forever — a stuck check would block every later check.
    req.setTimeout(30_000, () => req.destroy(Object.assign(new Error('Update check timed out'), { code: 'ETIMEDOUT' })));
  });
}

/**
 * Download file from URL with redirects and progress calculation
 */
function downloadFileWithProgress(
  fileUrl: string,
  destPath: string,
  onProgress: (percent: number, transferred: number, total: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const requestUrl = (targetUrl: string) => {
      const parsedUrl = new URL(targetUrl);
      const client = parsedUrl.protocol === 'https:' ? https : http;

      const req = client
        .get(targetUrl, { headers: { 'User-Agent': 'Axiom-Stock-Ledger-Updater' } }, (res) => {
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume(); // drain so this request finishes and its timeout can't fire
            return requestUrl(res.headers.location);
          }

          if (res.statusCode !== 200) {
            return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
          }

          const total = parseInt(res.headers['content-length'] || '0', 10);
          let transferred = 0;
          const fileStream = fs.createWriteStream(destPath);

          res.on('data', (chunk) => {
            transferred += chunk.length;
            if (total > 0) {
              const percent = Math.min(100, Math.round((transferred / total) * 100));
              onProgress(percent, transferred, total);
            }
          });

          res.pipe(fileStream);

          // Connection dropped mid-download: discard the partial file.
          res.on('error', (err) => {
            fileStream.destroy();
            fs.unlink(destPath, () => {});
            reject(err);
          });

          fileStream.on('finish', () => {
            fileStream.close();
            if (total > 0 && transferred < total) {
              fs.unlink(destPath, () => {});
              return reject(Object.assign(new Error('Update download incomplete'), { code: 'ECONNRESET' }));
            }
            resolve();
          });

          fileStream.on('error', (err) => {
            fs.unlink(destPath, () => {});
            reject(err);
          });
        })
        .on('error', reject);
      // Stalled connection: fail so the next periodic check can retry.
      req.setTimeout(60_000, () => req.destroy(Object.assign(new Error('Update download stalled'), { code: 'ETIMEDOUT' })));
    };

    requestUrl(fileUrl);
  });
}

/**
 * Send IPC event to renderer window
 */
function sendStatus(status: string, data?: Record<string, any>) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater-status', { status, ...data });
  }
}
