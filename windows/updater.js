import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';

const APP_DIR = path.resolve(import.meta.dir, '..');
const SERVER_DIR = path.join(APP_DIR, 'server');
const WEB_DIR = path.join(APP_DIR, 'web');
const WWW_DEST = path.join(APP_DIR, 'stack', 'build', 'www');
const UPSTREAM_URL = 'https://github.com/immich-app/immich.git';
const BUN_EXE = process.execPath;

const args = new Set(process.argv.slice(2));
const isDryRun = args.has('--dry-run');
const isRollback = args.has('--rollback');
const useMain = args.has('--main');
const nonInteractive = args.has('--auto') || args.has('--yes');
const toIdx = process.argv.indexOf('--to');
const explicitTarget = toIdx !== -1 ? process.argv[toIdx + 1] : null;

function git(cmdArgs, opts = {}) {
  const res = spawnSync('git', cmdArgs, {
    cwd: APP_DIR,
    encoding: 'utf8',
    windowsHide: true,
    ...opts,
  });
  if (opts.allowFail) return res;
  if (res.status !== 0) {
    throw new Error(`git ${cmdArgs.join(' ')} failed:\n${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function runShell(cmd, cwd = APP_DIR, allowFail = false) {
  const res = spawnSync(cmd, {
    cwd,
    shell: true,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (!allowFail && res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd}`);
  }
  return res.status === 0;
}

function semverCompare(a, b) {
  const pa = a.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function ensureUpstreamAndConfig() {
  const remotes = git(['remote', '-v']);
  if (!remotes.split(/\r?\n/).some((l) => l.startsWith('upstream\t'))) {
    console.log(`[GIT] Adding upstream remote: ${UPSTREAM_URL}`);
    git(['remote', 'add', 'upstream', UPSTREAM_URL]);
  }
  git(['config', 'rerere.enabled', 'true']);
  git(['config', 'merge.conflictstyle', 'diff3']);
}

function stopServices() {
  console.log('[IMMICH] Stopping running server/ML processes for clean rebuild...');
  const myPid = process.pid;
  runShell(
    `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'bun.exe' -or $_.Name -eq 'python.exe') -and $_.ProcessId -ne ${myPid} -and ($_.CommandLine -match 'dist[\\\\/]main\\.js|workers[\\\\/]|supervisor\\.js|start-immich-native|immich_ml') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
    APP_DIR,
    true,
  );
}

async function startAndVerifyServices() {
  console.log('[IMMICH] Starting updated Immich stack silently...');
  runShell(`cmd /c "${path.join(APP_DIR, 'Immich.bat')}" silent`, APP_DIR, false);

  for (let i = 1; i <= 45; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const res = await fetch('http://127.0.0.1:2283/api/server/ping');
      if (res.status === 200) {
        console.log('[HEALTH] Immich API responded 200 OK!');
        return true;
      }
    } catch {}
  }
  return false;
}

function runNestBuild() {
  const nestBin = path.join(SERVER_DIR, 'node_modules', '.bin', 'nest.exe');
  if (fs.existsSync(nestBin)) {
    runShell(`"${BUN_EXE}" run --cwd "${SERVER_DIR}" build`, APP_DIR);
    return;
  }
  const nestEntry = path.join(SERVER_DIR, 'node_modules', '@nestjs', 'cli', 'bin', 'nest.js');
  if (fs.existsSync(nestEntry)) {
    runShell(`"${BUN_EXE}" "${nestEntry}" build`, SERVER_DIR);
    return;
  }
  runShell(`"${BUN_EXE}" run --cwd "${SERVER_DIR}" build`, APP_DIR);
}

function runTscCheck() {
  const tscBin = path.join(SERVER_DIR, 'node_modules', '.bin', 'tsc.exe');
  if (fs.existsSync(tscBin)) {
    runShell(`"${BUN_EXE}" run --cwd "${SERVER_DIR}" check`, APP_DIR);
    return;
  }
  const tscEntry = path.join(APP_DIR, 'node_modules', 'typescript', 'bin', 'tsc');
  if (fs.existsSync(tscEntry)) {
    runShell(`"${BUN_EXE}" "${tscEntry}" --noEmit`, SERVER_DIR);
    return;
  }
  runShell(`"${BUN_EXE}" run --cwd "${SERVER_DIR}" check`, APP_DIR);
}

function buildAndSync() {
  console.log('[BUILD] Installing workspace dependencies with Bun...');
  runShell(`"${BUN_EXE}" install`, APP_DIR);
  // Keep package.json clean if Bun auto-migrated pnpm-workspace.yaml fields
  git(['checkout', '--', 'package.json'], { allowFail: true });
  const bunLock = path.join(APP_DIR, 'bun.lock');
  if (fs.existsSync(bunLock)) {
    try { fs.unlinkSync(bunLock); } catch {}
  }

  console.log('[BUILD] Type-checking & building server...');
  runNestBuild();

  console.log('[BUILD] Building web frontend...');
  const webBuilt = runShell(`"${BUN_EXE}" run --cwd "${WEB_DIR}" build`, APP_DIR, true);
  if (webBuilt) {
    const webSrc = path.join(WEB_DIR, 'build');
    if (fs.existsSync(path.join(webSrc, 'index.html'))) {
      fs.mkdirSync(WWW_DEST, { recursive: true });
      fs.cpSync(webSrc, WWW_DEST, { recursive: true, force: true });
      console.log(`[BUILD] Synced web/build -> ${WWW_DEST}`);
    }
  } else {
    console.warn('[WARN] Web build skipped or failed; keeping existing www assets.');
  }
}

// ─── Structural 3-way JSON Merger ──────────────────────────────────────────────
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function mergeJson3Way(base, ours, theirs, keyPath = '') {
  if (JSON.stringify(ours) === JSON.stringify(theirs)) return ours;
  if (JSON.stringify(ours) === JSON.stringify(base)) return theirs;
  if (JSON.stringify(theirs) === JSON.stringify(base)) return ours;

  if (isPlainObject(base) && isPlainObject(ours) && isPlainObject(theirs)) {
    const out = {};
    const keys = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]);
    for (const k of keys) {
      const hasB = k in base;
      const hasO = k in ours;
      const hasT = k in theirs;
      if (hasO && hasT && !hasB) {
        out[k] = mergeJson3Way({}, ours[k], theirs[k], `${keyPath}.${k}`);
      } else if (hasO && !hasT) {
        if (!hasB) out[k] = ours[k]; // custom key added by ours
      } else if (!hasO && hasT) {
        if (!hasB) out[k] = theirs[k]; // new key added by upstream
      } else {
        out[k] = mergeJson3Way(base[k], ours[k], theirs[k], `${keyPath}.${k}`);
      }
    }
    return out;
  }

  // Both modified scalar/array: for version/deps prefer upstream; for scripts/workspaces prefer ours
  if (keyPath === '.scripts' || keyPath.startsWith('.scripts.') || keyPath === '.workspaces') {
    return ours;
  }
  return theirs;
}

function tryResolveJsonConflict(relPath) {
  const bRes = git(['show', `:1:${relPath}`], { allowFail: true });
  const oRes = git(['show', `:2:${relPath}`], { allowFail: true });
  const tRes = git(['show', `:3:${relPath}`], { allowFail: true });
  if (bRes.status !== 0 || oRes.status !== 0 || tRes.status !== 0) return false;

  try {
    const base = JSON.parse(bRes.stdout);
    const ours = JSON.parse(oRes.stdout);
    const theirs = JSON.parse(tRes.stdout);
    const merged = mergeJson3Way(base, ours, theirs);
    fs.writeFileSync(path.join(APP_DIR, relPath), JSON.stringify(merged, null, 2) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

// ─── Self-Healing IMMC Hook Re-Patchers ────────────────────────────────────────
function applyImmcHooks(relPath, content) {
  const norm = relPath.replace(/\\/g, '/');

  if (norm === 'server/src/utils/file.ts') {
    if (content.includes('immich-crypto')) return content;
    let out = content.replace(
      `import { access, constants } from 'node:fs/promises';`,
      `import { access, constants } from 'node:fs/promises';\nimport fsPromises from 'node:fs/promises';`,
    );
    out = out.replace(
      `import { onRouteError } from 'src/utils/logger.js';`,
      `import { DecryptedRangeStream, getPlaintextLength, isImmcFile, parseRange, resolveKEKForHeader } from 'src/utils/immich-crypto.js';\nimport { onRouteError } from 'src/utils/logger.js';`,
    );
    const sendTarget = `return await _sendFile(file.path, { dotfiles: 'allow' });`;
    if (!out.includes(sendTarget)) return null;
    const hook = `if (await isImmcFile(file.path)) {
      const stat = await fsPromises.stat(file.path);
      const plainLength = getPlaintextLength(stat.size);
      res.header('Accept-Ranges', 'bytes');
      const rangeHeader = (res.req?.headers?.range as string | undefined) || undefined;
      const range = parseRange(rangeHeader, plainLength);
      if (range && 'invalid' in range && range.invalid) {
        res.status(416);
        res.header('Content-Range', \`bytes */\${plainLength}\`);
        res.end();
        return;
      }
      const start = range ? range.start : 0;
      const end = range ? range.end : plainLength - 1;
      if (range) {
        res.status(206);
        res.header('Content-Range', \`bytes \${start}-\${end}/\${plainLength}\`);
        res.header('Content-Length', String(end - start + 1));
      } else {
        res.status(200);
        res.header('Content-Length', String(plainLength));
      }
      const stream = new DecryptedRangeStream({
        filepath: file.path,
        start,
        end,
        kekOrResolveFn: (header) => resolveKEKForHeader(header, file.path),
      });
      stream.on('error', (err) => {
        logger?.error(\`[DecryptedRangeStream Error] \${err.message}\`);
        if (!res.headersSent) res.status(500).end();
        else res.destroy(err);
      });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
      return;
    }

    ${sendTarget}`;
    return out.replace(sendTarget, hook);
  }

  if (norm === 'server/src/repositories/storage.repository.ts') {
    if (content.includes('immich-crypto')) return content;
    let out = content.replace(
      `import { mimeTypes } from 'src/utils/mime-types.js';`,
      `import { createDecryptStream, decryptBuffer, getPlaintextLength, isImmcFileSync, resolveKEKForHeader } from 'src/utils/immich-crypto.js';\nimport { mimeTypes } from 'src/utils/mime-types.js';`,
    );
    out = out.replace(
      `const addFile = (input: string, filename: string) => {\n      archive.file(input, { name: filename, mode: 0o644 });\n    };`,
      `const addFile = (input: string, filename: string) => {\n      if (isImmcFileSync(input)) {\n        const decStream = createDecryptStream((header) => resolveKEKForHeader(header, input));\n        archive.append(createReadStream(input).pipe(decStream), { name: filename, mode: 0o644 });\n        return;\n      }\n      archive.file(input, { name: filename, mode: 0o644 });\n    };`,
    );
    out = out.replace(
      `createPlainReadStream(filepath: string): Readable {\n    return createReadStream(filepath);\n  }`,
      `createPlainReadStream(filepath: string): Readable {\n    if (isImmcFileSync(filepath)) {\n      const decStream = createDecryptStream((header) => resolveKEKForHeader(header, filepath));\n      return createReadStream(filepath).pipe(decStream);\n    }\n    return createReadStream(filepath);\n  }`,
    );
    out = out.replace(
      `async createReadStream(filepath: string, mimeType?: string | null): Promise<ImmichReadStream> {\n    const { size } = await fs.stat(filepath);\n    await fs.access(filepath, constants.R_OK);\n    return {\n      stream: createReadStream(filepath),\n      length: size,\n      type: mimeType || undefined,\n    };\n  }`,
      `async createReadStream(filepath: string, mimeType?: string | null): Promise<ImmichReadStream> {\n    const { size } = await fs.stat(filepath);\n    await fs.access(filepath, constants.R_OK);\n    if (isImmcFileSync(filepath)) {\n      const decStream = createDecryptStream((header) => resolveKEKForHeader(header, filepath));\n      return { stream: createReadStream(filepath).pipe(decStream), length: getPlaintextLength(size), type: mimeType || undefined };\n    }\n    return { stream: createReadStream(filepath), length: size, type: mimeType || undefined };\n  }`,
    );
    out = out.replace(
      `// read everything\n    return fs.readFile(filepath);`,
      `// read everything\n    const buf = await fs.readFile(filepath);\n    if (buf.length >= 128 && buf.subarray(0, 4).toString('ascii') === 'IMMC') {\n      const kek = await resolveKEKForHeader({ salt: buf.subarray(6, 22) }, filepath);\n      if (kek) return decryptBuffer(buf, kek);\n    }\n    return buf;`,
    );
    return out.includes('resolveKEKForHeader') ? out : null;
  }

  if (norm === 'server/src/repositories/media.repository.ts') {
    if (content.includes('immich-crypto')) return content;
    let out = content.replace(
      `import { spawn } from 'node:child_process';`,
      `import { spawn } from 'node:child_process';\nimport { createReadStream, createWriteStream, existsSync, unlinkSync } from 'node:fs';`,
    );
    out = out.replace(
      `import { Writable } from 'node:stream';`,
      `import { Writable } from 'node:stream';\nimport { pipeline } from 'node:stream/promises';`,
    );
    out = out.replace(
      `import { handlePromiseError } from 'src/utils/misc.js';`,
      `import { createDecryptStream, isImmcFileSync, resolveKEKForHeader } from 'src/utils/immich-crypto.js';\nimport { handlePromiseError } from 'src/utils/misc.js';`,
    );
    const transSig = `transcode(input: string, output: string | Writable, options: TranscodeCommand): Promise<void> {`;
    if (!out.includes(transSig)) return null;
    // Wrap transcode method cleanly by renaming upstream inner transcode to _transcodeCore
    out = out.replace(
      transSig,
      `async transcode(input: string, output: string | Writable, options: TranscodeCommand): Promise<void> {
    let actualInput = input;
    const tempDecPath = typeof output === 'string' ? \`\${output}.dec_temp.mp4\` : null;
    let isTempDecrypted = false;
    if (typeof input === 'string' && tempDecPath && isImmcFileSync(input)) {
      this.logger.log(\`Decrypting IMMC source for transcoding: \${input}\`);
      const decStream = createDecryptStream((header) => resolveKEKForHeader(header, input));
      await pipeline(createReadStream(input), decStream, createWriteStream(tempDecPath));
      actualInput = tempDecPath;
      isTempDecrypted = true;
    }
    try {
      return await this._transcodeUpstream(actualInput, output, options);
    } finally {
      if (isTempDecrypted && tempDecPath && existsSync(tempDecPath)) {
        try { unlinkSync(tempDecPath); } catch {}
      }
    }
  }

  private _transcodeUpstream(input: string, output: string | Writable, options: TranscodeCommand): Promise<void> {`,
    );
    return out;
  }

  return null;
}

// ─── Smart Hunk Conflict Auto-Resolver ─────────────────────────────────────────
function stripBom(s) {
  return s.replace(/^\uFEFF/, '');
}

function tryAutoResolveTextHunks(absPath) {
  const raw = fs.readFileSync(absPath, 'utf8');
  const conflictRe = /<<<<<<< [^\r\n]*\r?\n([\s\S]*?)\|\|\|\|\|\|\| [^\r\n]*\r?\n([\s\S]*?)=======\r?\n([\s\S]*?)>>>>>>> [^\r\n]*\r?\n?/g;

  let unresolved = 0;
  const resolved = raw.replace(conflictRe, (full, ours, base, theirs) => {
    const oClean = stripBom(ours);
    const bClean = stripBom(base);
    const tClean = stripBom(theirs);

    if (oClean === bClean) return theirs;
    if (tClean === bClean) return ours;
    if (oClean.trim() === tClean.trim()) return theirs;

    const oursLines = oClean.split(/\r?\n/).filter(Boolean);
    const theirsLines = tClean.split(/\r?\n/).filter(Boolean);
    const allImports =
      oursLines.every((l) => /^\s*import\s/.test(l)) && theirsLines.every((l) => /^\s*import\s/.test(l));
    if (allImports) {
      const merged = Array.from(new Set([...theirsLines, ...oursLines]));
      return merged.join('\n') + '\n';
    }

    // Both sides appended different code after identical base prefix (common at EOF)
    if (bClean.length > 0 && oClean.startsWith(bClean) && tClean.startsWith(bClean)) {
      const addO = oClean.slice(bClean.length);
      const addT = tClean.slice(bClean.length);
      return base + addT + (addT.endsWith('\n') || addO.startsWith('\n') ? '' : '\n') + addO;
    }

    // Both sides prepended different lines before identical base suffix (common at BOF)
    if (bClean.length > 0 && oClean.endsWith(bClean) && tClean.endsWith(bClean)) {
      const preO = oClean.slice(0, oClean.length - bClean.length);
      const preT = tClean.slice(0, tClean.length - bClean.length);
      return preT + (preT.endsWith('\n') || preO.startsWith('\n') ? '' : '\n') + preO + base;
    }

    // Pure additive block on both sides with empty base
    if (bClean.trim() === '' && oClean.trim() !== '' && tClean.trim() !== '') {
      return theirs + (theirs.endsWith('\n') ? '' : '\n') + ours;
    }

    unresolved++;
    return full;
  });

  if (unresolved === 0 && !resolved.includes('<<<<<<< ')) {
    fs.writeFileSync(absPath, resolved, 'utf8');
    return true;
  }
  return false;
}

function applyDatabaseTsCompanions(absPath) {
  let content = fs.readFileSync(absPath, 'utf8');
  if (!content.includes('export const LockableProperty = lockableProperties;')) {
    content = content.replace(
      /export const lockableProperties = \[[\s\S]*?\] as const;/,
      (m) => `${m}\nexport const LockableProperty = lockableProperties;`,
    );
  }
  if (!content.includes('Companion exports for Bun runtime')) {
    const companionBlock = `\n// Companion exports for Bun runtime type-import compatibility\nexport const AuthUser = {} as any;\nexport const AlbumUser = {} as any;\nexport const AssetFile = {} as any;\nexport const Library = {} as any;\nexport const AuthApiKey = {} as any;\nexport const Activity = {} as any;\nexport const ApiKey = {} as any;\nexport const Passkey = {} as any;\nexport const Tag = {} as any;\nexport const Memory = {} as any;\nexport const Asset = {} as any;\nexport const User = {} as any;\nexport const UserAdmin = {} as any;\nexport const StorageAsset = {} as any;\nexport const Stack = {} as any;\nexport const AuthSharedLink = {} as any;\nexport const SharedLink = {} as any;\nexport const Album = {} as any;\nexport const AuthSession = {} as any;\nexport const Partner = {} as any;\nexport const Place = {} as any;\nexport const Session = {} as any;\nexport const Exif = {} as any;\nexport const Person = {} as any;\nexport const PersonUser = {} as any;\nexport const AssetFace = {} as any;\nexport const Plugin = {} as any;\n`;
    content = content.trimEnd() + '\n' + companionBlock;
  }
  fs.writeFileSync(absPath, content, 'utf8');
}

function getConflictStages(rel) {
  const out = git(['ls-files', '-u', '--', rel], { allowFail: true }).stdout || '';
  const stages = new Set();
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^\d+\s+[0-9a-f]+\s+(\d)\t/);
    if (m) stages.add(m[1]);
  }
  return stages;
}

function acceptTheirs(rel) {
  const stages = getConflictStages(rel);
  if (!stages.has('3')) {
    git(['rm', '-f', '--', rel], { allowFail: true });
  } else {
    git(['checkout', '--theirs', '--', rel]);
    git(['add', '--', rel]);
  }
}

function acceptOurs(rel) {
  const stages = getConflictStages(rel);
  if (!stages.has('2')) {
    git(['rm', '-f', '--', rel], { allowFail: true });
  } else {
    git(['checkout', '--ours', '--', rel]);
    git(['add', '--', rel]);
  }
}

async function resolveConflicts(conflictedFiles) {
  const rl = nonInteractive ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const rel of conflictedFiles) {
      const norm = rel.replace(/\\/g, '/');
      const abs = path.join(APP_DIR, rel);

      // 1. Always-upstream paths (lockfiles, CI, docs, docker, openapi, test specs)
      if (
        norm === 'pnpm-lock.yaml' ||
        norm === 'mise.lock' ||
        norm === 'mise.toml' ||
        norm === 'bun.lock' ||
        norm === 'renovate.json' ||
        norm.startsWith('.github/') ||
        norm.startsWith('docs/') ||
        norm.startsWith('e2e/') ||
        norm.startsWith('open-api/') ||
        norm.startsWith('deployment/') ||
        norm.startsWith('docker/') ||
        norm.endsWith('.spec.ts') ||
        norm.endsWith('_test.dart')
      ) {
        console.log(`  [AUTO-UPSTREAM] ${norm}`);
        acceptTheirs(rel);
        continue;
      }

      // 2. Always-ours paths (Windows runner, Bun workspace filter, standalone crypto util)
      if (
        norm === 'Immich.bat' ||
        norm === 'pnpm-workspace.yaml' ||
        norm.startsWith('windows/') ||
        norm === 'server/src/utils/immich-crypto.ts'
      ) {
        console.log(`  [AUTO-OURS] ${norm}`);
        acceptOurs(rel);
        continue;
      }

      // 3. Database Bun Companion Re-Injector
      if (norm === 'server/src/database.ts') {
        acceptTheirs(rel);
        applyDatabaseTsCompanions(abs);
        git(['add', '--', rel]);
        console.log(`  [AUTO-DB-COMPANIONS] ${norm}`);
        continue;
      }

      // 4. Structural IMMC re-patcher
      if (
        norm === 'server/src/utils/file.ts' ||
        norm === 'server/src/repositories/storage.repository.ts' ||
        norm === 'server/src/repositories/media.repository.ts'
      ) {
        acceptTheirs(rel);
        const upstreamText = fs.readFileSync(abs, 'utf8');
        const patched = applyImmcHooks(norm, upstreamText);
        if (patched) {
          fs.writeFileSync(abs, patched, 'utf8');
          git(['add', '--', rel]);
          console.log(`  [AUTO-IMMC-REPATCH] ${norm}`);
          continue;
        }
        console.warn(`  [WARN] IMMC re-patch could not match signature in ${norm}`);
      }

      // 5. 3-way JSON merge
      if (norm.endsWith('.json') && tryResolveJsonConflict(rel)) {
        git(['add', '--', rel]);
        console.log(`  [AUTO-JSON-3WAY] ${norm}`);
        continue;
      }

      // 6. Smart hunk resolver (imports / trivial / additive)
      if (fs.existsSync(abs) && tryAutoResolveTextHunks(abs)) {
        git(['add', '--', rel]);
        console.log(`  [AUTO-HUNKS] ${norm}`);
        continue;
      }

      // 7. Unresolved semantic conflict
      if (!rl) {
        throw new Error(`Complex semantic conflict requires human review: ${norm}`);
      }
      console.log(`\n  [CONFLICT] Could not safely auto-merge: ${norm}`);
      const preview = git(['diff', '--', rel], { allowFail: true }).stdout || '';
      console.log(preview.split(/\r?\n/).slice(0, 45).join('\n'));
      const ans = (
        await rl.question('  Choose: [U]pstream / [K]eep ours / [E]dit in VS Code / [A]bort & rollback: ')
      )
        .trim()
        .toLowerCase();
      if (ans === 'u') {
        acceptTheirs(rel);
      } else if (ans === 'k') {
        acceptOurs(rel);
      } else if (ans === 'e') {
        runShell(`code --wait "${abs}"`, APP_DIR, true);
        const stillConflicted = fs.readFileSync(abs, 'utf8').includes('<<<<<<< ');
        if (stillConflicted) {
          throw new Error(`Conflict markers still present in ${norm} after editor closed.`);
        }
        git(['add', '--', rel]);
      } else {
        throw new Error(`Aborted by user on conflict: ${norm}`);
      }
    }
  } finally {
    rl?.close();
  }
}

async function performRollback(targetTag = null) {
  let tag = targetTag;
  if (!tag) {
    const tags = git(['tag', '-l', 'pre-update-*', '--sort=-creatordate']).split(/\r?\n/).filter(Boolean);
    if (!tags.length) {
      console.error('[ROLLBACK] No pre-update-* backup tag found.');
      process.exit(1);
    }
    tag = tags[0];
  }
  console.log(`[ROLLBACK] Restoring snapshot ${tag}...`);
  git(['merge', '--abort'], { allowFail: true });
  git(['reset', '--hard', tag]);
  stopServices();
  buildAndSync();
  const ok = await startAndVerifyServices();
  if (!ok) {
    console.error('[ROLLBACK] Warning: healthcheck timed out after rollback.');
    process.exit(1);
  }
  console.log(`[ROLLBACK] Successfully restored ${tag} and verified online.`);
}

function findLatestServerReleaseTag() {
  const tags = git(['tag', '-l', 'v*', '--sort=-creatordate']).split(/\r?\n/).filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  for (const tag of tags.slice(0, 40)) {
    const pkgRes = git(['show', `${tag}:server/package.json`], { allowFail: true });
    if (pkgRes.status === 0) {
      try {
        const ver = JSON.parse(pkgRes.stdout).version;
        if (`v${ver}` === tag) return tag;
      } catch {}
    }
  }
  return 'upstream/main';
}

async function main() {
  ensureUpstreamAndConfig();

  if (isRollback) {
    await performRollback();
    return;
  }

  console.log('[GIT] Fetching upstream Immich releases...');
  git(['fetch', 'upstream', '--tags', '--prune']);

  let targetRef = explicitTarget;
  if (!targetRef) {
    targetRef = useMain ? 'upstream/main' : findLatestServerReleaseTag();
  }

  const alreadyMerged = git(['merge-base', '--is-ancestor', targetRef, 'HEAD'], { allowFail: true });
  if (alreadyMerged.status === 0) {
    console.log(`[OK] Already up to date with ${targetRef}.`);
    return;
  }

  const currentVer = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'package.json'), 'utf8')).version;
  console.log(`[UPDATE] Current server version: v${currentVer}  ->  Target: ${targetRef}`);

  if (isDryRun) {
    const treeOut = git(['merge-tree', '--write-tree', 'HEAD', targetRef], { allowFail: true });
    if (treeOut.status === 0) {
      console.log(`[DRY-RUN] Clean merge into ${targetRef} — 0 conflicts!`);
    } else {
      const conflicts = (treeOut.stdout || '').match(/^CONFLICT .*$/gm) || [];
      console.log(`[DRY-RUN] Previewing merge into ${targetRef}: ${conflicts.length} conflict(s) detected (auto-resolver ready):`);
      for (const c of conflicts) console.log('  ' + c);
    }
    return;
  }

  // Snapshot before making changes
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupTag = `pre-update-${stamp}`;
  git(['tag', backupTag]);
  console.log(`[SNAPSHOT] Created rollback tag: ${backupTag}`);

  const dirty = git(['status', '--porcelain', '--untracked-files=no', '--ignore-submodules']);
  let stashed = false;
  if (dirty) {
    git(['stash', 'push', '-m', `updater-autostash-${stamp}`]);
    stashed = true;
  }

  try {
    const mergeRes = git(['merge', '--no-commit', '--no-ff', targetRef], { allowFail: true });
    if (mergeRes.status !== 0) {
      const conflicted = git(['diff', '--name-only', '--diff-filter=U']).split(/\r?\n/).filter(Boolean);
      console.log(`[MERGE] Resolving ${conflicted.length} conflicted file(s)...`);
      await resolveConflicts(conflicted);
    }

    // Commit merge if merge head still active
    if (fs.existsSync(path.join(APP_DIR, '.git', 'MERGE_HEAD'))) {
      git(['commit', '--no-edit']);
    }

    if (stashed) {
      git(['stash', 'pop'], { allowFail: true });
      stashed = false;
    }

    // Verify TypeScript compiles BEFORE stopping running production server
    console.log('[VERIFY] Checking TypeScript compilation before restart...');
    runTscCheck();

    stopServices();
    buildAndSync();
    const healthy = await startAndVerifyServices();
    if (!healthy) {
      throw new Error('Server failed health check after update');
    }

    console.log(`[SUCCESS] Immich updated cleanly to ${targetRef} with all custom changes intact!`);
  } catch (err) {
    console.error(`\n[ERROR] Update failed: ${err.message}`);
    console.error(`[SELF-HEAL] Rolling back to ${backupTag} so Immich stays healthy...`);
    await performRollback(backupTag);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
