import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const APP_DIR = path.resolve(import.meta.dir, '..');
const SERVER_DIR = path.join(APP_DIR, 'server');
const ML_DIR = path.join(APP_DIR, 'machine-learning');
const STACK_DIR = path.join(APP_DIR, 'stack');

function loadEnvFile(envPath) {
  const vars = {};
  if (!fs.existsSync(envPath)) return vars;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return vars;
}

const serverEnv = loadEnvFile(path.join(SERVER_DIR, '.env'));
const LOG_FILE = path.join(STACK_DIR, 'immich-server.log');
const ERR_FILE = path.join(STACK_DIR, 'immich-server.err.log');
const ML_LOG = path.join(STACK_DIR, 'immich-ml.log');
const ML_ERR = path.join(STACK_DIR, 'immich-ml.err.log');

const DB_DIR = fs.existsSync('G:\\immich\\Database\\PG_VERSION')
  ? 'G:\\immich\\Database'
  : path.join(STACK_DIR, 'pgsql-data');
const PID_FILE = path.join(DB_DIR, 'postmaster.pid');
const PG_CTL = path.join(STACK_DIR, 'pgsql-14', 'bin', 'pg_ctl.exe');
const PG_LOG = path.join(STACK_DIR, 'pgsql.log');
const REDIS_EXE = path.join(STACK_DIR, 'redis', 'redis-server.exe');
const FFMPEG_BIN = path.join(STACK_DIR, 'ffmpeg', 'bin');
const BUN_EXE = process.execPath;
const PYTHON_EXE = path.join(STACK_DIR, 'python312', 'python.exe');
const ML_VENV = path.join(STACK_DIR, 'ml-venv');
const MODEL_CACHE = path.join(STACK_DIR, 'model-cache');
const IMMICH_PORT = serverEnv.IMMICH_PORT || '2283';

let mlProc = null;
let immichProc = null;

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
  try {
    process.stdout.write(line);
  } catch {}
}

function run(cmd, opts = {}) {
  try {
    return execSync(cmd, { encoding: 'utf8', windowsHide: true, stdio: 'pipe', ...opts });
  } catch (err) {
    return err.stdout || '';
  }
}

function waitMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

log('=== STARTING IMMICH NATIVE SUPERVISOR ===');

// 1. Clean stale postmaster.pid if Postgres isn't actually running
try {
  const psOut = run('tasklist /FI "IMAGENAME eq postgres.exe"');
  if (!psOut.includes('postgres.exe') && fs.existsSync(PID_FILE)) {
    log('[PG] Removing stale postmaster.pid...');
    fs.unlinkSync(PID_FILE);
  }
} catch {}

// 2. Enforce Firewall isolation (API port open, PostgreSQL 5432 local-only)
try {
  run(`netsh advfirewall firewall delete rule name="Immich Server (Port ${IMMICH_PORT})"`);
  run(`netsh advfirewall firewall add rule name="Immich Server (Port ${IMMICH_PORT})" dir=in action=allow protocol=TCP localport=${IMMICH_PORT} profile=any`);
  run('netsh advfirewall firewall delete rule name="PostgreSQL-Block-External"');
  run('netsh advfirewall firewall add rule name="PostgreSQL-Block-External" dir=in action=block protocol=TCP localport=5432 remoteip=192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,100.64.0.0/10,Internet profile=any');
} catch {}

// 3. Tailscale HTTPS proxy if installed
try {
  const tsExe = 'C:\\Program Files\\Tailscale\\tailscale.exe';
  if (fs.existsSync(tsExe)) {
    run(`"${tsExe}" serve --bg ${IMMICH_PORT}`, { timeout: 15000 });
  }
} catch {}

// 4. OpenSSH Server if installed
try {
  const sshDir = 'C:\\Program Files\\OpenSSH';
  if (fs.existsSync(path.join(sshDir, 'sshd.exe'))) {
    const scQuery = run('sc.exe query sshd');
    if (!scQuery.includes('RUNNING')) {
      run('net start sshd');
    }
  }
} catch {}

// 5. Ensure Redis is running
try {
  const redisCheck = run('tasklist /FI "IMAGENAME eq redis-server.exe"');
  if (!redisCheck.includes('redis-server.exe') && fs.existsSync(REDIS_EXE)) {
    log('[REDIS] Launching Redis...');
    spawn(REDIS_EXE, ['--port', '6379', '--daemonize', 'no'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  }
} catch (e) {
  log(`[REDIS] Error: ${e.message}`);
}

// 6. Ensure PostgreSQL is running
try {
  if (fs.existsSync(PG_CTL)) {
    const pgStatus = run(`"${PG_CTL}" -D "${DB_DIR}" status`);
    if (!pgStatus.includes('is running')) {
      log('[PG] Starting PostgreSQL...');
      run(`"${PG_CTL}" -D "${DB_DIR}" -l "${PG_LOG}" start`, { timeout: 15000 });
    }
  }
} catch (err) {
  log(`[PG] Start error: ${err.message}`);
}

// 7. Wait for PostgreSQL port 5432
let pgReady = false;
for (let i = 1; i <= 15; i++) {
  try {
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: 5432 }, () => {
        sock.end();
        resolve(true);
      });
      sock.on('error', reject);
      setTimeout(() => {
        sock.destroy();
        reject(new Error('timeout'));
      }, 1000);
    });
    pgReady = true;
    log('[PG] Port 5432 ready.');
    break;
  } catch {
    waitMs(1000);
  }
}

if (!pgReady) {
  log('[PG FATAL] PostgreSQL failed to respond on port 5432.');
  process.exit(1);
}

// 8. Clean up stale Immich/ML/supervisor processes
try {
  const psOut = run('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -like \'*bun*\' -or $_.Name -like \'*python*\' } | Select-Object ProcessId, CommandLine"');
  for (const l of psOut.split('\n')) {
    if (
      l.includes('dist/main.js') ||
      l.includes('dist\\main.js') ||
      l.includes('workers\\api.js') ||
      l.includes('workers\\microservices.js') ||
      l.includes('immich_ml')
    ) {
      const match = l.match(/\s*(\d+)\s+/);
      if (match) run(`taskkill /F /PID ${match[1]}`);
    }
    if (l.includes('supervisor.js') || l.includes('start-immich-native.js')) {
      const match = l.match(/\s*(\d+)\s+/);
      if (match && Number(match[1]) !== process.pid) run(`taskkill /F /PID ${match[1]}`);
    }
  }
} catch {}

function killTree(pid) {
  if (!pid) return;
  run(`taskkill /F /T /PID ${pid}`);
}

function startMlService() {
  if (!fs.existsSync(PYTHON_EXE)) {
    log('[ML WARN] Python not found at ' + PYTHON_EXE);
    return;
  }
  log('[ML] Launching Machine Learning Service (port 3003)...');
  const mlOut = fs.openSync(ML_LOG, 'a');
  const mlErr = fs.openSync(ML_ERR, 'a');
  const certPath = path.join(ML_VENV, 'Lib', 'site-packages', 'certifi', 'cacert.pem');

  try {
    mlProc = spawn(
      PYTHON_EXE,
      ['-m', 'uvicorn', 'immich_ml.main:app', '--host', '127.0.0.1', '--port', '3003', '--workers', '1'],
      {
        cwd: ML_DIR,
        detached: true,
        stdio: ['ignore', mlOut, mlErr],
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONPATH: `${ML_DIR};${path.join(ML_VENV, 'Lib', 'site-packages')}`,
          IMMICH_PORT: '3003',
          IMMICH_HOST: '127.0.0.1',
          MACHINE_LEARNING_CACHE_FOLDER: MODEL_CACHE,
          MACHINE_LEARNING_MODEL_TTL: '180',
          NO_PROXY: '*',
          no_proxy: '*',
          HTTP_PROXY: '',
          HTTPS_PROXY: '',
          http_proxy: '',
          https_proxy: '',
          SSL_CERT_FILE: certPath,
          REQUESTS_CA_BUNDLE: certPath,
          PATH: `${path.join(STACK_DIR, 'python312')};${path.join(ML_VENV, 'Scripts')};${FFMPEG_BIN};${process.env.PATH}`,
        },
      },
    );
    mlProc.unref();
    log(`[ML] PID ${mlProc.pid}`);
  } finally {
    try { fs.closeSync(mlOut); } catch {}
    try { fs.closeSync(mlErr); } catch {}
  }
}

function startImmichServer() {
  log('[IMMICH] Launching Immich Server (dist/main.js)...');
  const outStream = fs.openSync(LOG_FILE, 'a');
  const errStream = fs.openSync(ERR_FILE, 'a');

  try {
    immichProc = spawn(BUN_EXE, ['--env-file=.env', 'dist/main.js'], {
      cwd: SERVER_DIR,
      detached: true,
      stdio: ['ignore', outStream, errStream],
      windowsHide: true,
      env: {
        ...process.env,
        ...serverEnv,
        IMMICH_MACHINE_LEARNING_URL: 'http://127.0.0.1:3003',
        NO_PROXY: '*',
        no_proxy: '*',
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        PATH: `${FFMPEG_BIN};${path.dirname(BUN_EXE)};${process.env.PATH}`,
      },
    });
    immichProc.unref();
    log(`[IMMICH] PID ${immichProc.pid}`);
  } finally {
    try { fs.closeSync(outStream); } catch {}
    try { fs.closeSync(errStream); } catch {}
  }
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

startMlService();
startImmichServer();

let immichHealthy = false;
let mlHealthy = false;
// Allow up to 5 minutes for cold-boot PostgreSQL + TypeORM migrations before entering steady-state supervision.
for (let i = 1; i <= 300; i++) {
  waitMs(1000);
  if (!mlHealthy) {
    try {
      const r = await fetch('http://127.0.0.1:3003/ping', { signal: AbortSignal.timeout(3000) });
      if (r.status === 200) {
        log('[HEALTH] ML Port 3003 OK');
        mlHealthy = true;
      }
    } catch {}
  }
  if (!immichHealthy) {
    try {
      const r = await fetch(`http://127.0.0.1:${IMMICH_PORT}/api/server/ping`, { signal: AbortSignal.timeout(3000) });
      if (r.status === 200) {
        log('[HEALTH] Immich Port 2283 OK');
        immichHealthy = true;
      }
    } catch {}
  }
  if (!isPidAlive(immichProc?.pid)) {
    log('[SUPERVISOR] Immich server exited during startup, relaunching...');
    startImmichServer();
  }
  if (immichHealthy && mlHealthy) break;
}

if (!immichHealthy) {
  log('[HEALTH WARN] Immich server still initializing after 300s; continuing supervision loop instead of exiting.');
} else {
  log(`=== IMMICH ONLINE (ML: ${mlHealthy}) ===`);
}

let mlFailCount = 0;
let immichFailCount = 0;

setInterval(async () => {
  let mlOk = false;
  try {
    const mlRes = await fetch('http://127.0.0.1:3003/ping', { signal: AbortSignal.timeout(4000) });
    if (mlRes.status === 200) {
      mlOk = true;
      mlFailCount = 0;
    } else {
      log('[WARN] ML status ' + mlRes.status);
    }
  } catch {}

  if (!mlOk) {
    const mlAlive = isPidAlive(mlProc?.pid);
    mlFailCount++;
    if (!mlAlive || mlFailCount >= 3) {
      log(`[SUPERVISOR] Restarting ML service (alive=${mlAlive}, fails=${mlFailCount})...`);
      if (mlAlive) killTree(mlProc.pid);
      mlFailCount = 0;
      startMlService();
    }
  }

  let immichOk = false;
  try {
    const res = await fetch(`http://127.0.0.1:${IMMICH_PORT}/api/server/ping`, { signal: AbortSignal.timeout(4000) });
    if (res.status === 200) {
      immichOk = true;
      immichFailCount = 0;
    } else {
      log('[WARN] Immich status ' + res.status);
    }
  } catch {}

  if (!immichOk) {
    const alive = isPidAlive(immichProc?.pid);
    immichFailCount++;
    if (!alive || immichFailCount >= 4) {
      log(`[SUPERVISOR] Restarting Immich server (alive=${alive}, fails=${immichFailCount})...`);
      if (alive) {
        killTree(immichProc.pid);
        waitMs(1000);
      }
      immichFailCount = 0;
      startImmichServer();
    }
  }
}, 30000);
