import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import postgres from '../server/node_modules/postgres/src/index.js';
import {
  HEADER_SIZE,
  createDecryptStream,
  createEncryptStream,
  deriveKEK,
  fetchEscrowFromSSO,
  isImmcFileSync,
  parseHeader,
  resolveKEKForHeader,
  syncEscrowToSSO,
  unwrapDEK,
} from '../server/dist/utils/immich-crypto.js';

const APP_DIR = path.resolve(import.meta.dir, '..');
const SERVER_DIR = path.join(APP_DIR, 'server');
const STACK_DIR = path.join(APP_DIR, 'stack');
const CHECKPOINT_FILE = path.join(STACK_DIR, 'migration_checkpoint.json');

// Curated 256-word BIP-39 English subset (12 words = 96-bit entropy; human-readable & scrypt KDF hardened)
const WORDLIST = [
  'abandon','ability','able','about','above','absent','absorb','abstract','absurd','abuse','access','accident',
  'account','accuse','achieve','acid','acoustic','acquire','across','act','action','actor','actress','actual',
  'adapt','add','addict','address','adjust','admit','adult','advance','advice','aerobic','affair','afford',
  'afraid','again','age','agent','agree','ahead','aim','air','airport','aisle','alarm','album',
  'alcohol','alert','alien','all','alley','allow','almost','alone','alpha','already','also','alter',
  'always','amateur','amazing','among','amount','amused','analyst','anchor','ancient','anger','angle','angry',
  'animal','ankle','announce','annual','another','answer','antenna','antique','anxiety','any','apart','apology',
  'appear','apple','approve','april','arch','arctic','area','arena','argue','arm','armed','armor',
  'army','around','arrange','arrest','arrive','arrow','art','artefact','artist','artwork','ask','aspect',
  'assault','asset','assist','assume','asthma','athlete','atom','attack','attend','attitude','attract','auction',
  'audit','august','aunt','author','auto','autumn','average','avocado','avoid','awake','aware','away',
  'awesome','awful','awkward','axis','baby','bachelor','bacon','badge','bag','balance','balcony','ball',
  'bamboo','banana','banner','bar','barely','bargain','barrel','base','basic','basket','battle','beach',
  'bean','beauty','because','become','beef','before','begin','behave','behind','believe','below','belt',
  'bench','benefit','best','betray','better','between','beyond','bicycle','bid','bike','bind','biology',
  'bird','birth','bitter','black','blade','blame','blanket','blast','bleak','bless','blind','blood',
  'blossom','blouse','blue','blur','blush','board','boat','body','boil','bomb','bone','bonus',
  'book','boost','border','boring','borrow','boss','bottom','bounce','box','boy','bracket','brain',
  'brand','brass','brave','bread','breeze','brick','bridge','brief','bright','bring','brisk','broccoli',
  'broken','bronze','broom','brother','brown','brush','bubble','buddy','budget','buffalo','build','bulb',
  'bulk','bullet','bundle','bunker','burden','burger','burst','bus','business','busy','butter','buyer',
  'buzz','cabbage','cabin','cable','cactus','cage','cake','call','calm','camera','camp','can',
  'canal','cancel','candy','cannon','canoe','canvas','canyon','capable','capital','captain','car','carbon',
  'card','cargo','carpet','carry','cart','case','cash','casino','castle','casual','cat','catalog',
  'catch','category','cattle','caught','cause','caution','cave','ceiling','celery','cement','census','century',
  'cereal','certain','chair','chalk','champion','change','chaos','chapter','charge','chase','chat','cheap',
  'check','cheese','chef','cherry','chest','chicken','chief','child','chimney','choice','choose','chronic',
  'chuckle','chunk','churn','cigar','cinnamon','circle','citizen','city','civil','claim','clap','clarify',
  'claw','clay','clean','clerk','clever','click','client','cliff','climb','clinic','clip','clock',
  'clog','close','cloth','cloud','clown','club','clump','cluster','clutch','coach','coast','coconut',
];

function generateRecoveryPhrase() {
  const words = [];
  for (let i = 0; i < 12; i++) {
    words.push(WORDLIST[crypto.randomInt(0, WORDLIST.length)]);
  }
  return words.join(' ');
}

function loadEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (!process.env[k]) process.env[k] = v;
  }
}

function loadCheckpoint() {
  if (fs.existsSync(CHECKPOINT_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(CHECKPOINT_FILE, 'utf8'));
      if (!parsed.warnings) parsed.warnings = [];
      return parsed;
    } catch {}
  }
  return { completedPaths: {}, warnings: [], stats: { encryptedCount: 0, verifiedExistingCount: 0, totalBytes: 0 } };
}

function saveCheckpoint(cp) {
  fs.mkdirSync(path.dirname(CHECKPOINT_FILE), { recursive: true });
  fs.writeFileSync(CHECKPOINT_FILE, JSON.stringify(cp, null, 2), 'utf8');
}

async function hashFile(filepath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filepath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function decryptAndHash(filepath, kek) {
  const hash = crypto.createHash('sha256');
  const dec = createDecryptStream(kek);
  const src = fs.createReadStream(filepath);
  src.on('error', (e) => dec.destroy(e));
  src.pipe(dec);
  for await (const chunk of dec) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function ensureUserEscrow(email) {
  let escrow = await fetchEscrowFromSSO(email);
  if (escrow?.mnemonic && escrow?.salt) {
    const saltBuf = Buffer.from(escrow.salt, 'hex');
    const kek = deriveKEK(escrow.mnemonic, saltBuf);
    return { email, kek, saltBuf, created: false };
  }

  const mnemonic = generateRecoveryPhrase();
  const saltBuf = crypto.randomBytes(16);
  const saltHex = saltBuf.toString('hex');
  const kek = deriveKEK(mnemonic, saltBuf);
  const fingerprint = crypto.createHash('sha256').update(kek).digest('hex').slice(0, 16);

  const synced = await syncEscrowToSSO(email, mnemonic, saltHex, fingerprint);
  if (!synced) {
    throw new Error(`SSO Vault sync FAILED for ${email} — aborting before touching any files!`);
  }

  // Strict read-back verification from cloud vault
  const readBack = await fetchEscrowFromSSO(email);
  if (!readBack || readBack.mnemonic !== mnemonic || readBack.salt !== saltHex) {
    throw new Error(`SSO Vault read-back verification FAILED for ${email} — aborting!`);
  }

  return { email, kek, saltBuf, created: true };
}

async function encryptFileZeroLoss(filepath, userKek, userSaltBuf, cp) {
  if (!filepath || !fs.existsSync(filepath)) return 'missing';

  if (cp.completedPaths[filepath] && isImmcFileSync(filepath)) {
    return 'skipped';
  }

  const stat = fs.statSync(filepath);
  if (!stat.isFile() || stat.size === 0) return 'skipped';

  if (isImmcFileSync(filepath)) {
    // Verify we can unlock existing IMMC file (either with this user's KEK or dynamically via Immich SSO)
    const fd = fs.openSync(filepath, 'r');
    const hdrBuf = Buffer.alloc(HEADER_SIZE);
    fs.readSync(fd, hdrBuf, 0, HEADER_SIZE, 0);
    fs.closeSync(fd);
    const hdr = parseHeader(hdrBuf);
    let canUnlock = false;
    if (hdr) {
      try {
        unwrapDEK(userKek, hdr.wrapIv, hdr.encDek, hdr.wrapTag);
        canUnlock = true;
      } catch {
        const dynamicKek = await resolveKEKForHeader(hdr, filepath);
        canUnlock = !!dynamicKek;
      }
    }
    if (!canUnlock) {
      console.warn(`  [WARN] Existing IMMC file did not match active SSO keys (skipping): ${filepath}`);
      cp.warnings.push({ path: filepath, reason: 'existing_immc_unmatched_key', at: new Date().toISOString() });
      return 'skipped';
    }
    cp.completedPaths[filepath] = { size: stat.size, verifiedExisting: true, at: new Date().toISOString() };
    cp.stats.verifiedExistingCount++;
    return 'already_immc';
  }

  const tmpPath = `${filepath}.enc.tmp`;
  const bakPath = `${filepath}.orig.bak`;

  const origHash = await hashFile(filepath);
  await pipeline(fs.createReadStream(filepath), createEncryptStream(userKek, userSaltBuf), fs.createWriteStream(tmpPath));
  const decHash = await decryptAndHash(tmpPath, userKek);

  if (origHash !== decHash) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw new Error(`SHA-256 PARITY MISMATCH on ${filepath}: orig=${origHash} dec=${decHash}`);
  }

  fs.renameSync(filepath, bakPath);
  try {
    fs.renameSync(tmpPath, filepath);
    if (!isImmcFileSync(filepath)) {
      throw new Error(`Post-swap IMMC magic verification failed for ${filepath}`);
    }
    fs.utimesSync(filepath, stat.atime, stat.mtime);
    fs.unlinkSync(bakPath);
  } catch (swapErr) {
    if (fs.existsSync(bakPath)) {
      try { if (fs.existsSync(filepath)) fs.unlinkSync(filepath); } catch {}
      fs.renameSync(bakPath, filepath);
    }
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw swapErr;
  }

  cp.completedPaths[filepath] = { origSize: stat.size, sha256: origHash, at: new Date().toISOString() };
  cp.stats.encryptedCount++;
  cp.stats.totalBytes += stat.size;
  return 'encrypted';
}

async function main() {
  loadEnv(path.join(SERVER_DIR, '.env'));

  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const provisionOnly = args.includes('--provision-only');
  const provisionKeys = args.includes('--provision-keys') || provisionOnly || !dryRun;
  const runAll = args.includes('--all');
  const usersIdx = args.indexOf('--users');
  const targetEmails = usersIdx !== -1 ? args[usersIdx + 1].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : [];

  if (!runAll && !targetEmails.length && !dryRun && !provisionOnly) {
    console.log('Usage: bun run windows/migrate_encryption.js [--all | --users a@b.com,c@d.com] [--dry-run] [--provision-only]');
    process.exit(1);
  }

  const sql = postgres({
    host: process.env.DB_HOSTNAME || '127.0.0.1',
    port: Number(process.env.DB_PORT || '5432'),
    user: process.env.DB_USERNAME || 'postgres',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_DATABASE_NAME || 'immich',
  });

  const allUsers = await sql`SELECT id, email, "storageLabel", "isAdmin", "profileImagePath" FROM "user" WHERE "deletedAt" IS NULL ORDER BY "isAdmin" DESC, email ASC`;
  const users = runAll || ((dryRun || provisionOnly) && !targetEmails.length)
    ? allUsers
    : allUsers.filter((u) => targetEmails.includes(u.email.toLowerCase()));

  console.log(`\n=== IMMICH FULL-SERVER ENVELOPE ENCRYPTION ENGINE ===`);
  console.log(`Mode: ${provisionOnly ? 'PROVISION KEYS ONLY' : dryRun ? 'DRY RUN (No files modified)' : 'LIVE ZERO-LOSS MIGRATION'}`);
  console.log(`Accounts selected: ${users.length}`);

  const cp = loadCheckpoint();

  for (const user of users) {
    console.log(`\n------------------------------------------------------------`);
    console.log(`[USER] ${user.storageLabel || user.id} (${user.email})`);

    let userVault = null;
    if (provisionKeys) {
      userVault = await ensureUserEscrow(user.email);
      console.log(`  [SSO VAULT] ${userVault.created ? 'Provisioned & Verified NEW 12-word recovery key' : 'Loaded existing recovery key'}`);
    } else {
      const existing = await fetchEscrowFromSSO(user.email);
      console.log(`  [SSO VAULT] ${existing?.mnemonic ? 'Key exists' : 'No key yet (will provision during live run)'}`);
    }

    if (provisionOnly) continue;

    const assets = await sql`
      SELECT id, "originalPath", visibility, "fileCreatedAt"
      FROM asset
      WHERE "ownerId" = ${user.id} AND "deletedAt" IS NULL
      ORDER BY CASE WHEN visibility = 'locked' THEN 0 ELSE 1 END, "fileCreatedAt" ASC
    `;

    const assetFiles = await sql`
      SELECT af.path
      FROM asset_file af
      INNER JOIN asset a ON a.id = af."assetId"
      WHERE a."ownerId" = ${user.id} AND a."deletedAt" IS NULL
      ORDER BY CASE WHEN a.visibility = 'locked' THEN 0 ELSE 1 END, a."fileCreatedAt" ASC
    `;

    const personThumbs = await sql`
      SELECT "thumbnailPath" AS path FROM person WHERE "ownerId" = ${user.id} AND "thumbnailPath" != ''
    `;

    const uniquePaths = [];
    const seen = new Set();
    const pushPath = (p) => {
      if (p && !seen.has(p)) {
        seen.add(p);
        uniquePaths.push(p);
      }
    };

    if (user.profileImagePath) pushPath(user.profileImagePath);
    for (const a of assets) pushPath(a.originalPath);
    for (const af of assetFiles) pushPath(af.path);
    for (const pt of personThumbs) pushPath(pt.path);

    if (dryRun) {
      let existCount = 0;
      let immcCount = 0;
      let plainCount = 0;
      let plainBytes = 0;
      for (const fp of uniquePaths) {
        if (!fs.existsSync(fp)) continue;
        existCount++;
        if (isImmcFileSync(fp)) immcCount++;
        else {
          plainCount++;
          plainBytes += fs.statSync(fp).size;
        }
      }
      console.log(`  [FILES] totalOnDisk=${existCount}, alreadyIMMC=${immcCount}, plaintextToEncrypt=${plainCount} (${(plainBytes / 1024 ** 3).toFixed(2)} GB)`);
      continue;
    }

    let encryptedNow = 0;
    let alreadyImmc = 0;
    let skipped = 0;
    let missing = 0;

    for (let idx = 0; idx < uniquePaths.length; idx++) {
      const fp = uniquePaths[idx];
      const status = await encryptFileZeroLoss(fp, userVault.kek, userVault.saltBuf, cp);
      if (status === 'encrypted') encryptedNow++;
      else if (status === 'already_immc') alreadyImmc++;
      else if (status === 'missing') missing++;
      else skipped++;

      if ((idx + 1) % 50 === 0 || idx === uniquePaths.length - 1) {
        saveCheckpoint(cp);
        console.log(`  [PROGRESS] ${user.storageLabel || user.email}: ${idx + 1}/${uniquePaths.length} (encrypted=${encryptedNow}, immc=${alreadyImmc}, skipped=${skipped}, missing=${missing})`);
      }
    }
  }

  saveCheckpoint(cp);
  await sql.end();
  console.log(`\n=== COMPLETED ===`);
  console.log(`Total encrypted this/all runs: ${cp.stats.encryptedCount}, verified existing IMMC: ${cp.stats.verifiedExistingCount}, bytes=${(cp.stats.totalBytes / 1024 ** 3).toFixed(2)} GB`);
}

main().catch((err) => {
  console.error('\n[FATAL MIGRATION ERROR]', err);
  process.exit(1);
});
