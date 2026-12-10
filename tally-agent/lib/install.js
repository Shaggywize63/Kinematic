'use strict';
// Windows auto-start via Task Scheduler (no service wrapper / no dependencies).
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { dataDir, isPackaged } = require('./config');

const TASK = 'Kinematic Tally Connector';

function run(cmd, args) { return spawnSync(cmd, args, { encoding: 'utf-8', windowsHide: true }); }

/** Wait without blocking the event loop forever (Windows needs a moment to release a stopped .exe). */
function pause(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/**
 * Copy this .exe over the installed one. The installed copy is locked while the background task
 * runs it, so the task is stopped first and the copy retried briefly. Never throws: a failed copy
 * is reported and the old copy keeps running, which is better than leaving pairing half-done.
 */
function replaceInstalledExe(exe, log, ops = { copy: fs.copyFileSync, end: () => run('schtasks', ['/End', '/TN', TASK]), wait: pause }) {
  if (path.resolve(process.execPath) === path.resolve(exe)) return true;
  ops.end();                                       // stop the running connector so its .exe is unlocked
  for (let attempt = 1; attempt <= 5; attempt++) {
    try { ops.copy(process.execPath, exe); return true; }
    catch (e) {
      if (attempt === 5) { log(`Could not update the installed connector (${e.code || e.message}). Close any running connector window and run this again.`); return false; }
      ops.wait(1000 * attempt);
    }
  }
  return false;
}

function install(log) {
  if (process.platform !== 'win32') { log('Auto-start install is Windows-only; run "node index.js run" under your own supervisor.'); return false; }
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  let exe, args;
  if (isPackaged()) {
    exe = path.join(dir, 'kinematic-tally-agent.exe');
    replaceInstalledExe(exe, log);
    args = 'run';
  } else {
    exe = process.execPath;
    args = `"${path.resolve(__dirname, '..', 'index.js')}" run`;
  }
  const tr = `"${exe}" ${args}`;
  const create = run('schtasks', ['/Create', '/TN', TASK, '/TR', tr, '/SC', 'ONSTART', '/RU', 'SYSTEM', '/RL', 'HIGHEST', '/F']);
  if (create.status !== 0) { log(`Could not register the startup task (run as Administrator?): ${(create.stderr || create.stdout || '').trim()}`); return false; }
  // The config holds the agent secret: restrict the folder to SYSTEM + Administrators.
  run('icacls', [dir, '/inheritance:r', '/grant:r', 'SYSTEM:(OI)(CI)F', 'Administrators:(OI)(CI)F']);
  // Restart, so the running connector loads the connection that was just paired (a task that is
  // already running ignores /Run and would keep the old settings).
  run('schtasks', ['/End', '/TN', TASK]);
  run('schtasks', ['/Run', '/TN', TASK]);
  log(`Installed. "${TASK}" starts automatically with Windows and is running now.`);
  return true;
}
function uninstall(log) {
  if (process.platform !== 'win32') return false;
  run('schtasks', ['/End', '/TN', TASK]);
  const r = run('schtasks', ['/Delete', '/TN', TASK, '/F']);
  log(r.status === 0 ? 'Startup task removed.' : `Nothing to remove (${(r.stderr || '').trim()})`);
  return true;
}
/** Windows: true when this process has administrator rights (needed to register the startup task). */
function isAdmin() {
  if (process.platform !== 'win32') return true;
  return run('net', ['session']).status === 0;
}
/** Re-launch this .exe elevated (shows the normal Windows "Do you want to allow…" prompt). Returns true if launched. */
function relaunchElevated() {
  if (process.platform !== 'win32' || !isPackaged()) return false;
  const exe = process.execPath.replace(/'/g, "''");
  const r = run('powershell', ['-NoProfile', '-Command', `Start-Process -FilePath '${exe}' -Verb RunAs`]);
  return r.status === 0;
}

module.exports = { install, uninstall, isAdmin, relaunchElevated, replaceInstalledExe, TASK };
