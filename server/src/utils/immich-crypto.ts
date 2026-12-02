import crypto from 'node:crypto';
import {
  close as fsClose,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fstat as fsFstat,
  open as fsOpen,
  openSync,
  read as fsRead,
  readFileSync,
  readSync,
  Stats,
  unlinkSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform, TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import postgres from 'postgres';

export const HEADER_SIZE = 128;
export const MAGIC = Buffer.from('IMMC', 'ascii');
export const CHUNK_SIZE = 64 * 1024; // 64 KB plaintext
export const TAG_SIZE = 16;
export const ENCRYPTED_CHUNK_SIZE = CHUNK_SIZE + TAG_SIZE; // 65552 bytes

export interface ImmcHeader {
  version: number;
  cipherId: number;
  salt: Buffer;
  fileIv: Buffer;
  wrapIv: Buffer;
  encDek: Buffer;
  wrapTag: Buffer;
  fileTag: Buffer;
}

export type KekResolver = Buffer | ((header: ImmcHeader) => Buffer | null | Promise<Buffer | null>);

const kekCache = new Map<string, { kek: Buffer; expiresAt: number }>();
const userKekMap = new Map<string, Buffer>();
const userSaltMap = new Map<string, Buffer>();
const inflightUserKeyProvisions = new Map<string, Promise<{ email: string; kek: Buffer; saltBuf: Buffer; created: boolean } | null>>();
const negativeEscrowCache = new Map<string, number>();

// Curated 256-word BIP-39 English subset (12 words = 96-bit entropy; human-readable & scrypt KDF hardened)
const RECOVERY_WORDLIST = [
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

export function generateRecoveryPhrase(): string {
  const bytes = crypto.randomBytes(12);
  const words: string[] = [];
  for (let i = 0; i < 12; i++) {
    words.push(RECOVERY_WORDLIST[bytes[i]]);
  }
  return words.join(' ');
}

interface ImmichUserRecord {
  id: string;
  email: string;
  storageLabel: string | null;
  isAdmin: boolean;
}

let cachedUsers: { rows: ImmichUserRecord[]; expiresAt: number } | null = null;
let inflightUsersPromise: Promise<ImmichUserRecord[]> | null = null;
let parsedDotEnv: Record<string, string> | null = null;

function readEnvWithFallback(key: string): string {
  if (process.env[key]) return process.env[key] as string;
  if (!parsedDotEnv) {
    parsedDotEnv = {};
    for (const candidate of [
      path.join(process.cwd(), '.env'),
      path.resolve(import.meta.dirname ?? process.cwd(), '..', '..', '.env'),
    ]) {
      if (existsSync(candidate)) {
        for (const raw of readFileSync(candidate, 'utf8').split(/\r?\n/)) {
          const line = raw.trim();
          if (!line || line.startsWith('#')) continue;
          const eq = line.indexOf('=');
          if (eq !== -1) parsedDotEnv[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
        }
        break;
      }
    }
  }
  return parsedDotEnv[key] || '';
}

function getSsoConfig() {
  return {
    clientId: readEnvWithFallback('SSO_CLIENT_ID'),
    clientSecret: readEnvWithFallback('SSO_CLIENT_SECRET'),
    vaultUrl: readEnvWithFallback('SSO_VAULT_URL') || 'https://www.meetbhingradiya.in/api/sso/vault',
  };
}

export async function invalidateUserRosterCache(): Promise<void> {
  cachedUsers = null;
}

async function getActiveUsers(forceRefresh = false): Promise<ImmichUserRecord[]> {
  if (!forceRefresh && cachedUsers && Date.now() < cachedUsers.expiresAt) {
    return cachedUsers.rows;
  }
  if (!forceRefresh && inflightUsersPromise) return inflightUsersPromise;

  inflightUsersPromise = (async () => {
    const host = readEnvWithFallback('DB_HOSTNAME') || '127.0.0.1';
    const port = Number(readEnvWithFallback('DB_PORT') || '5432');
    const username = readEnvWithFallback('DB_USERNAME') || 'postgres';
    const password = readEnvWithFallback('DB_PASSWORD') || '';
    const database = readEnvWithFallback('DB_DATABASE_NAME') || 'immich';
    const sql = postgres({ host, port, username, password, database, max: 1, connect_timeout: 5 });
    try {
      const rows = await sql<ImmichUserRecord[]>`
        SELECT id, email, "storageLabel", "isAdmin"
        FROM "user"
        WHERE "deletedAt" IS NULL
      `;
      cachedUsers = { rows, expiresAt: Date.now() + 5 * 60 * 1000 };
      return rows;
    } catch (err) {
      console.warn('[ImmichCrypto] User roster query failed:', (err as Error).message);
      return cachedUsers?.rows ?? [];
    } finally {
      await sql.end({ timeout: 2 }).catch(() => {});
      inflightUsersPromise = null;
    }
  })();

  return inflightUsersPromise;
}

export function setCachedKEK(identifier: string, kek: Buffer, ttlMs = 24 * 60 * 60 * 1000): void {
  if (!identifier || !kek) return;
  kekCache.set(identifier.toLowerCase(), {
    kek,
    expiresAt: Date.now() + ttlMs,
  });
}

export function getCachedKEK(identifier: string): Buffer | null {
  if (!identifier) return null;
  const entry = kekCache.get(identifier.toLowerCase());
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    kekCache.delete(identifier.toLowerCase());
    return null;
  }
  return entry.kek;
}

export function deriveKEK(mnemonicOrPassphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(mnemonicOrPassphrase.trim(), salt, 32, {
    N: 32768,
    r: 8,
    p: 2,
    maxmem: 64 * 1024 * 1024,
  });
}

export function wrapDEK(kek: Buffer, dek: Buffer) {
  const wrapIv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, wrapIv);
  const encDek = Buffer.concat([cipher.update(dek), cipher.final()]);
  const wrapTag = cipher.getAuthTag();
  return { wrapIv, encDek, wrapTag };
}

export function unwrapDEK(kek: Buffer, wrapIv: Buffer, encDek: Buffer, wrapTag: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', kek, wrapIv);
  decipher.setAuthTag(wrapTag);
  return Buffer.concat([decipher.update(encDek), decipher.final()]);
}

export function buildHeader({
  salt,
  fileIv,
  wrapIv,
  encDek,
  wrapTag,
  fileTag,
}: {
  salt: Buffer;
  fileIv: Buffer;
  wrapIv: Buffer;
  encDek: Buffer;
  wrapTag: Buffer;
  fileTag?: Buffer | null;
}): Buffer {
  const buf = Buffer.alloc(HEADER_SIZE);
  buf.write('IMMC', 0, 4, 'ascii');
  buf.writeUInt8(1, 4); // v1
  buf.writeUInt8(1, 5); // AES-256-GCM
  salt.copy(buf, 6, 0, 16);
  fileIv.copy(buf, 22, 0, 12);
  wrapIv.copy(buf, 34, 0, 12);
  encDek.copy(buf, 46, 0, 32);
  wrapTag.copy(buf, 78, 0, 16);
  if (fileTag) fileTag.copy(buf, 94, 0, 16);
  return buf;
}

export function parseHeader(buf: Buffer): ImmcHeader | null {
  if (!buf || buf.length < HEADER_SIZE || buf.subarray(0, 4).toString('ascii') !== 'IMMC') {
    return null;
  }
  return {
    version: buf.readUInt8(4),
    cipherId: buf.readUInt8(5),
    salt: buf.subarray(6, 22),
    fileIv: buf.subarray(22, 34),
    wrapIv: buf.subarray(34, 46),
    encDek: buf.subarray(46, 78),
    wrapTag: buf.subarray(78, 94),
    fileTag: buf.subarray(94, 110),
  };
}

export function getChunkIV(baseIv: Buffer, chunkIndex: number): Buffer {
  const iv = Buffer.from(baseIv);
  iv.writeUInt32BE((iv.readUInt32BE(8) ^ chunkIndex) >>> 0, 8);
  return iv;
}

export function isImmcFileSync(filepath: string): boolean {
  try {
    const fd = openSync(filepath, 'r');
    const magicBuf = Buffer.alloc(4);
    readSync(fd, magicBuf, 0, 4, 0);
    closeSync(fd);
    return magicBuf.toString('ascii') === 'IMMC';
  } catch {
    return false;
  }
}

export async function isImmcFile(filepath: string): Promise<boolean> {
  try {
    const fd = await openFd(filepath, 'r');
    try {
      const magicBuf = Buffer.alloc(4);
      await readFd(fd, magicBuf, 0, 4, 0);
      return magicBuf.toString('ascii') === 'IMMC';
    } finally {
      await closeNumericFd(fd).catch(() => {});
    }
  } catch {
    return false;
  }
}

function openFd(filepath: string, flags: string): Promise<number> {
  return new Promise((resolve, reject) => {
    fsOpen(filepath, flags, (err, fd) => (err ? reject(err) : resolve(fd)));
  });
}

function fstatFd(fd: number): Promise<Stats> {
  return new Promise((resolve, reject) => {
    fsFstat(fd, (err, stats) => (err ? reject(err) : resolve(stats)));
  });
}

function readFd(fd: number, buffer: Buffer, offset: number, length: number, position: number): Promise<number> {
  return new Promise((resolve, reject) => {
    fsRead(fd, buffer, offset, length, position, (err, bytesRead) => (err ? reject(err) : resolve(bytesRead)));
  });
}

function closeNumericFd(fd: number): Promise<void> {
  return new Promise((resolve) => {
    fsClose(fd, () => resolve());
  });
}

export function getPlaintextLength(diskSize: number): number {
  if (!diskSize || diskSize <= HEADER_SIZE) return 0;
  const payloadSize = diskSize - HEADER_SIZE;
  const numFullChunks = Math.floor(payloadSize / ENCRYPTED_CHUNK_SIZE);
  const lastCipherLen = payloadSize % ENCRYPTED_CHUNK_SIZE;
  return lastCipherLen > 0
    ? numFullChunks * CHUNK_SIZE + (lastCipherLen - TAG_SIZE)
    : numFullChunks * CHUNK_SIZE;
}

export type ByteRangeResult = { start: number; end: number; invalid?: false } | { invalid: true };

export function parseRange(rangeHeader: string | undefined, totalLength: number): ByteRangeResult | null {
  if (!rangeHeader || typeof rangeHeader !== 'string' || !rangeHeader.startsWith('bytes=')) {
    return null;
  }
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return null;

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  let start: number;
  let end: number;

  if (startStr === '') {
    const suffix = Number.parseInt(endStr, 10);
    if (Number.isNaN(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalLength - suffix);
    end = totalLength - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    if (Number.isNaN(start)) return { invalid: true };
    if (endStr === '') {
      end = totalLength - 1;
    } else {
      end = Number.parseInt(endStr, 10);
      if (Number.isNaN(end)) return { invalid: true };
    }
  }

  if (start >= totalLength || start > end || start < 0) {
    return { invalid: true };
  }

  end = Math.min(end, totalLength - 1);
  return { start, end };
}

export class DecryptedRangeStream extends Readable {
  private readonly filepath: string;
  private readonly reqStart?: number;
  private readonly reqEnd?: number;
  private readonly kekOrResolveFn: KekResolver;
  private fd: number | null = null;
  private initialized = false;
  private currentChunk = 0;
  private finalEndChunk = 0;
  private plainLength = 0;
  private dek: Buffer | null = null;
  private fileIv: Buffer | null = null;
  private numFullChunks = 0;
  private lastCipherLen = 0;
  private actualStart = 0;
  private actualEnd = 0;
  private reading = false;
  private closePromise: Promise<void> | null = null;

  constructor({
    filepath,
    start,
    end,
    kekOrResolveFn,
    highWaterMark = 256 * 1024,
  }: {
    filepath: string;
    start?: number;
    end?: number;
    kekOrResolveFn: KekResolver;
    highWaterMark?: number;
  }) {
    super({ highWaterMark, autoDestroy: true });
    this.filepath = filepath;
    this.reqStart = start;
    this.reqEnd = end;
    this.kekOrResolveFn = kekOrResolveFn;
  }

  private closeFd(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const fd = this.fd;
    if (fd === null) return Promise.resolve();
    this.fd = null;
    this.closePromise = closeNumericFd(fd).finally(() => {
      this.closePromise = null;
    });
    return this.closePromise;
  }

  private async _init(): Promise<boolean> {
    const fd = await openFd(this.filepath, 'r');
    this.fd = fd;
    if (this.destroyed) {
      await this.closeFd();
      return false;
    }

    try {
      const stat = await fstatFd(fd);
      const diskSize = stat.size;
      const payloadSize = diskSize - HEADER_SIZE;
      this.numFullChunks = Math.floor(payloadSize / ENCRYPTED_CHUNK_SIZE);
      this.lastCipherLen = payloadSize % ENCRYPTED_CHUNK_SIZE;
      this.plainLength =
        this.lastCipherLen > 0
          ? this.numFullChunks * CHUNK_SIZE + (this.lastCipherLen - TAG_SIZE)
          : this.numFullChunks * CHUNK_SIZE;

      const headerBuf = Buffer.alloc(HEADER_SIZE);
      await readFd(fd, headerBuf, 0, HEADER_SIZE, 0);
      const header = parseHeader(headerBuf);
      if (!header) {
        throw new Error('Invalid IMMC header');
      }

      const kek = typeof this.kekOrResolveFn === 'function' ? await this.kekOrResolveFn(header) : this.kekOrResolveFn;
      if (this.destroyed) {
        await this.closeFd();
        return false;
      }
      if (!kek) {
        throw new Error('KEK not available for range decryption');
      }

      this.dek = unwrapDEK(kek, header.wrapIv, header.encDek, header.wrapTag);
      this.fileIv = header.fileIv;

      this.actualStart = Math.max(0, this.reqStart ?? 0);
      this.actualEnd = Math.min(this.plainLength - 1, this.reqEnd ?? this.plainLength - 1);

      if (this.actualStart > this.actualEnd || this.actualStart >= this.plainLength) {
        await this.closeFd();
        this.push(null);
        return false;
      }

      this.currentChunk = Math.floor(this.actualStart / CHUNK_SIZE);
      const endChunk = Math.floor(this.actualEnd / CHUNK_SIZE);
      const totalChunks = this.lastCipherLen > 0 ? this.numFullChunks + 1 : this.numFullChunks;
      this.finalEndChunk = Math.min(endChunk, totalChunks - 1);
      this.initialized = true;
      return true;
    } catch (err) {
      await this.closeFd();
      throw err;
    }
  }

  override async _read(): Promise<void> {
    if (this.reading || this.destroyed) return;
    this.reading = true;

    try {
      if (!this.initialized) {
        const canContinue = await this._init();
        if (!canContinue) {
          this.reading = false;
          return;
        }
      }

      while (this.currentChunk <= this.finalEndChunk) {
        if (this.destroyed || this.fd === null) {
          await this.closeFd();
          this.reading = false;
          return;
        }

        const k = this.currentChunk;
        const isLast = k === this.numFullChunks;
        const chunkDiskLen = isLast ? this.lastCipherLen : ENCRYPTED_CHUNK_SIZE;
        const chunkDiskOffset = HEADER_SIZE + k * ENCRYPTED_CHUNK_SIZE;

        const cipherBuf = Buffer.alloc(chunkDiskLen);
        const bytesRead = await readFd(this.fd, cipherBuf, 0, chunkDiskLen, chunkDiskOffset);
        if (bytesRead < chunkDiskLen) {
          throw new Error(`Unexpected EOF reading chunk ${k}`);
        }

        const tag = cipherBuf.subarray(chunkDiskLen - TAG_SIZE);
        const data = cipherBuf.subarray(0, chunkDiskLen - TAG_SIZE);
        const iv = getChunkIV(this.fileIv!, k);

        const decipher = crypto.createDecipheriv('aes-256-gcm', this.dek!, iv);
        decipher.setAuthTag(tag);
        const plainChunk = Buffer.concat([decipher.update(data), decipher.final()]);

        const chunkPlainStart = k * CHUNK_SIZE;
        const sliceStart = Math.max(0, this.actualStart - chunkPlainStart);
        const sliceEnd = Math.min(plainChunk.length, this.actualEnd - chunkPlainStart + 1);

        this.currentChunk++;

        if (sliceEnd > sliceStart) {
          const slice = plainChunk.subarray(sliceStart, sliceEnd);
          const shouldContinue = this.push(slice);
          if (!shouldContinue) {
            this.reading = false;
            return;
          }
        }
      }

      await this.closeFd();
      this.push(null);
    } catch (err) {
      await this.closeFd();
      this.destroy(err as Error);
    } finally {
      this.reading = false;
    }
  }

  override _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
    this.closeFd().then(
      () => callback(err),
      (closeErr) => callback(err ?? (closeErr as Error)),
    );
  }
}

export function createEncryptStream(kek: Buffer, salt: Buffer = crypto.randomBytes(16)): Transform {
  const fileIv = crypto.randomBytes(12);
  const dek = crypto.randomBytes(32);
  const { wrapIv, encDek, wrapTag } = wrapDEK(kek, dek);
  const header = buildHeader({ salt, fileIv, wrapIv, encDek, wrapTag, fileTag: null });

  let chunkIndex = 0;
  let bufferQueue: Buffer = Buffer.alloc(0);
  let headerSent = false;

  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      try {
        if (!headerSent) {
          this.push(header);
          headerSent = true;
        }

        bufferQueue = Buffer.concat([bufferQueue, chunk]);

        while (bufferQueue.length >= CHUNK_SIZE) {
          const slice = bufferQueue.subarray(0, CHUNK_SIZE);
          bufferQueue = bufferQueue.subarray(CHUNK_SIZE);

          const iv = getChunkIV(fileIv, chunkIndex++);
          const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
          const enc = cipher.update(slice);
          cipher.final();
          const tag = cipher.getAuthTag();

          this.push(Buffer.concat([enc, tag]));
        }

        callback();
      } catch (err) {
        callback(err as Error);
      }
    },

    flush(callback: TransformCallback) {
      try {
        if (!headerSent) {
          this.push(header);
          headerSent = true;
        }

        if (bufferQueue.length > 0) {
          const iv = getChunkIV(fileIv, chunkIndex++);
          const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
          const enc = cipher.update(bufferQueue);
          cipher.final();
          const tag = cipher.getAuthTag();

          this.push(Buffer.concat([enc, tag]));
          bufferQueue = Buffer.alloc(0);
        }

        callback();
      } catch (err) {
        callback(err as Error);
      }
    },
  });
}

export function createDecryptStream(resolveKekFn: KekResolver): Transform {
  let headerBuffer: Buffer = Buffer.alloc(0);
  let headerParsed = false;
  let isPlaintext = false;
  let dek: Buffer | null = null;
  let fileIv: Buffer | null = null;
  let chunkIndex = 0;
  let encBufferQueue: Buffer = Buffer.alloc(0);

  return new Transform({
    async transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      try {
        if (!headerParsed) {
          headerBuffer = Buffer.concat([headerBuffer, chunk]);
          if (headerBuffer.length < HEADER_SIZE) {
            return callback();
          }

          if (headerBuffer.subarray(0, 4).toString('ascii') !== 'IMMC') {
            isPlaintext = true;
            headerParsed = true;
            this.push(headerBuffer);
            headerBuffer = Buffer.alloc(0);
            return callback();
          }

          const parsed = parseHeader(headerBuffer.subarray(0, HEADER_SIZE))!;
          const kek = typeof resolveKekFn === 'function' ? await resolveKekFn(parsed) : resolveKekFn;
          if (!kek) {
            return callback(new Error('KEK not available for decryption'));
          }

          dek = unwrapDEK(kek, parsed.wrapIv, parsed.encDek, parsed.wrapTag);
          fileIv = parsed.fileIv;
          headerParsed = true;

          const leftover = headerBuffer.subarray(HEADER_SIZE);
          headerBuffer = Buffer.alloc(0);
          encBufferQueue = Buffer.concat([encBufferQueue, leftover]);
        } else if (isPlaintext) {
          this.push(chunk);
          return callback();
        } else {
          encBufferQueue = Buffer.concat([encBufferQueue, chunk]);
        }

        while (encBufferQueue.length >= ENCRYPTED_CHUNK_SIZE) {
          const block = encBufferQueue.subarray(0, ENCRYPTED_CHUNK_SIZE);
          encBufferQueue = encBufferQueue.subarray(ENCRYPTED_CHUNK_SIZE);

          const tag = block.subarray(CHUNK_SIZE);
          const data = block.subarray(0, CHUNK_SIZE);
          const iv = getChunkIV(fileIv!, chunkIndex++);

          const decipher = crypto.createDecipheriv('aes-256-gcm', dek!, iv);
          decipher.setAuthTag(tag);
          const plain = Buffer.concat([decipher.update(data), decipher.final()]);
          this.push(plain);
        }

        callback();
      } catch (err) {
        callback(err as Error);
      }
    },

    flush(callback: TransformCallback) {
      try {
        if (isPlaintext) {
          if (headerBuffer.length > 0) this.push(headerBuffer);
          return callback();
        }

        if (encBufferQueue.length > 0) {
          if (encBufferQueue.length < TAG_SIZE) {
            return callback(new Error('Corrupted ciphertext chunk: length smaller than auth tag'));
          }

          const tag = encBufferQueue.subarray(encBufferQueue.length - TAG_SIZE);
          const data = encBufferQueue.subarray(0, encBufferQueue.length - TAG_SIZE);
          const iv = getChunkIV(fileIv!, chunkIndex++);

          const decipher = crypto.createDecipheriv('aes-256-gcm', dek!, iv);
          decipher.setAuthTag(tag);
          const plain = Buffer.concat([decipher.update(data), decipher.final()]);
          this.push(plain);
          encBufferQueue = Buffer.alloc(0);
        }

        callback();
      } catch (err) {
        callback(err as Error);
      }
    },
  });
}

export function decryptBuffer(encBuf: Buffer, kek: Buffer): Buffer {
  if (!encBuf || encBuf.length < HEADER_SIZE) return encBuf;
  const header = parseHeader(encBuf);
  if (!header) return encBuf;

  const dek = unwrapDEK(kek, header.wrapIv, header.encDek, header.wrapTag);
  let offset = HEADER_SIZE;
  let chunkIndex = 0;
  const plainChunks: Buffer[] = [];

  while (offset < encBuf.length) {
    const remaining = encBuf.length - offset;
    const blockSize = Math.min(remaining, ENCRYPTED_CHUNK_SIZE);
    const block = encBuf.subarray(offset, offset + blockSize);
    offset += blockSize;

    const tag = block.subarray(block.length - TAG_SIZE);
    const data = block.subarray(0, block.length - TAG_SIZE);
    const iv = getChunkIV(header.fileIv, chunkIndex++);

    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv);
    decipher.setAuthTag(tag);
    plainChunks.push(Buffer.concat([decipher.update(data), decipher.final()]));
  }

  return Buffer.concat(plainChunks);
}

export async function decryptFileToTemp(inputPath: string, tempOutPath: string): Promise<void> {
  const decStream = createDecryptStream((header) => resolveKEKForHeader(header, inputPath));
  const inStream = createReadStream(inputPath);
  const outStream = createWriteStream(tempOutPath);
  await new Promise<void>((resolve, reject) => {
    inStream.pipe(decStream).pipe(outStream).on('finish', resolve).on('error', reject);
  });
}

export async function fetchEscrowFromSSO(userEmail: string): Promise<{ mnemonic?: string; salt?: string } | null> {
  if (!userEmail) return null;
  const emailKey = userEmail.toLowerCase();
  const negUntil = negativeEscrowCache.get(emailKey);
  if (negUntil && Date.now() < negUntil) return null;

  const { clientId, clientSecret, vaultUrl } = getSsoConfig();
  if (!clientId || !clientSecret) {
    console.error('[ImmichCrypto] Missing SSO_CLIENT_ID or SSO_CLIENT_SECRET in environment');
    return null;
  }
  try {
    const url = `${vaultUrl}?app=immich&email=${encodeURIComponent(userEmail)}`;
    const res = await fetch(url, {
      headers: {
        'x-sso-client-id': clientId,
        'x-sso-client-secret': clientSecret,
      },
    });
    if (res.status === 404) {
      negativeEscrowCache.set(emailKey, Date.now() + 10 * 60 * 1000);
      return null;
    }
    if (!res.ok) {
      console.warn(`[ImmichCrypto] SSO vault HTTP ${res.status} for ${userEmail}`);
      return null;
    }
    negativeEscrowCache.delete(emailKey);
    return (await res.json()) as { mnemonic?: string; salt?: string };
  } catch (err) {
    console.warn('[ImmichCrypto] Failed to fetch SSO escrow for', userEmail, (err as Error).message);
    return null;
  }
}

export async function syncEscrowToSSO(
  userEmail: string,
  mnemonic: string,
  salt: string,
  keyFingerprint: string,
): Promise<boolean> {
  if (!userEmail || !mnemonic || !salt) return false;
  const { clientId, clientSecret, vaultUrl } = getSsoConfig();
  if (!clientId || !clientSecret) return false;
  try {
    const res = await fetch(vaultUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sso-client-id': clientId,
        'x-sso-client-secret': clientSecret,
      },
      body: JSON.stringify({
        email: userEmail,
        appName: 'immich',
        mnemonic,
        salt,
        keyFingerprint,
      }),
    });
    if (res.ok) {
      negativeEscrowCache.delete(userEmail.toLowerCase());
    }
    return res.ok;
  } catch (err) {
    console.warn('[ImmichCrypto] Failed to sync escrow to SSO for', userEmail, (err as Error).message);
    return false;
  }
}

export async function resolveKEKForHeader(
  header: { salt: Buffer; wrapIv?: Buffer; encDek?: Buffer; wrapTag?: Buffer },
  filepath: string,
): Promise<Buffer | null> {
  const saltHex = header.salt.toString('hex');

  const canUnwrap = (kek: Buffer): boolean => {
    if (!header.wrapIv || !header.encDek || !header.wrapTag) return true;
    try {
      unwrapDEK(kek, header.wrapIv, header.encDek, header.wrapTag);
      return true;
    } catch {
      return false;
    }
  };

  // 1. Direct salt cache hit
  const cachedBySalt = getCachedKEK(saltHex);
  if (cachedBySalt && canUnwrap(cachedBySalt)) return cachedBySalt;

  // 2. Check all user KEKs already loaded in memory (handles random header salts with zero DB/network calls)
  for (const kek of userKekMap.values()) {
    if (canUnwrap(kek)) {
      setCachedKEK(saltHex, kek);
      return kek;
    }
  }

  // 3. Load Immich accounts dynamically from DB & prioritize path-matching user -> admins -> remaining users
  const normalizedPath = filepath.replace(/\\/g, '/').toLowerCase();
  const pathSegments = new Set(normalizedPath.split('/').filter(Boolean));

  const tryUsers = async (forceRefresh: boolean): Promise<Buffer | null> => {
    const users = await getActiveUsers(forceRefresh);
    const ranked = [...users].sort((a, b) => {
      const aMatch = pathSegments.has(a.id.toLowerCase()) || (a.storageLabel ? pathSegments.has(a.storageLabel.toLowerCase()) : false);
      const bMatch = pathSegments.has(b.id.toLowerCase()) || (b.storageLabel ? pathSegments.has(b.storageLabel.toLowerCase()) : false);
      if (aMatch !== bMatch) return aMatch ? -1 : 1;
      if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1;
      return 0;
    });

    for (const user of ranked) {
      const emailKey = user.email.toLowerCase();
      let kek = userKekMap.get(emailKey) ?? null;
      if (!kek) {
        const escrow = await fetchEscrowFromSSO(user.email);
        if (escrow?.mnemonic && escrow?.salt) {
          const saltBuf = Buffer.from(escrow.salt, 'hex');
          kek = deriveKEK(escrow.mnemonic, saltBuf);
          userKekMap.set(emailKey, kek);
          userSaltMap.set(emailKey, saltBuf);
          setCachedKEK(`user:${emailKey}`, kek);
        }
      }
      if (kek && canUnwrap(kek)) {
        setCachedKEK(saltHex, kek);
        return kek;
      }
    }
    return null;
  };

  const foundCached = await tryUsers(false);
  if (foundCached) return foundCached;

  const foundRefreshed = await tryUsers(true);
  if (foundRefreshed) return foundRefreshed;

  console.error(`[ImmichCrypto] Unable to unlock IMMC file "${filepath}" (salt=${saltHex})`);
  return null;
}

export async function ensureUserEncryptionKey(
  userIdOrEmail?: string | null,
  filepathHint?: string,
): Promise<{ email: string; kek: Buffer; saltBuf: Buffer; created: boolean } | null> {
  let targetUser: ImmichUserRecord | undefined;
  let users = await getActiveUsers();

  const findTarget = (list: ImmichUserRecord[]): ImmichUserRecord | undefined => {
    if (userIdOrEmail) {
      const needle = userIdOrEmail.trim().toLowerCase();
      const direct = list.find(
        (u) => u.id.toLowerCase() === needle || u.email.toLowerCase() === needle || u.storageLabel?.toLowerCase() === needle,
      );
      if (direct) return direct;
    }
    if (filepathHint) {
      const segments = new Set(filepathHint.replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean));
      const matched = list.find(
        (u) => segments.has(u.id.toLowerCase()) || (u.storageLabel ? segments.has(u.storageLabel.toLowerCase()) : false),
      );
      if (matched) return matched;
    }
    return undefined;
  };

  targetUser = findTarget(users);
  if (!targetUser && userIdOrEmail) {
    users = await getActiveUsers(true);
    targetUser = findTarget(users);
  }
  if (!targetUser) {
    targetUser = users.find((u) => u.isAdmin) ?? users[0];
  }

  const email = targetUser?.email ?? (userIdOrEmail && userIdOrEmail.includes('@') ? userIdOrEmail.trim() : '');
  if (!email) {
    return null;
  }

  const emailKey = email.toLowerCase();
  const cachedKek = userKekMap.get(emailKey);
  const cachedSalt = userSaltMap.get(emailKey);
  if (cachedKek && cachedSalt) {
    return { email, kek: cachedKek, saltBuf: cachedSalt, created: false };
  }

  const existingInflight = inflightUserKeyProvisions.get(emailKey);
  if (existingInflight) return existingInflight;

  const provisionPromise = (async () => {
    negativeEscrowCache.delete(emailKey);
    const existing = await fetchEscrowFromSSO(email);
    if (existing?.mnemonic && existing?.salt) {
      const saltBuf = Buffer.from(existing.salt, 'hex');
      const kek = deriveKEK(existing.mnemonic, saltBuf);
      userKekMap.set(emailKey, kek);
      userSaltMap.set(emailKey, saltBuf);
      setCachedKEK(`user:${emailKey}`, kek);
      return { email, kek, saltBuf, created: false };
    }

    const mnemonic = generateRecoveryPhrase();
    const saltHex = crypto.randomBytes(16).toString('hex');
    const saltBuf = Buffer.from(saltHex, 'hex');
    const kek = deriveKEK(mnemonic, saltBuf);
    const keyFingerprint = crypto.createHash('sha256').update(kek).digest('hex');

    const ok = await syncEscrowToSSO(email, mnemonic, saltHex, keyFingerprint);
    if (!ok) {
      throw new Error(`SSO Vault refused to store recovery key for ${email}`);
    }

    const verify = await fetchEscrowFromSSO(email);
    if (!verify?.mnemonic || verify.mnemonic.trim() !== mnemonic || verify.salt !== saltHex) {
      throw new Error(`SSO Vault read-back verification failed for ${email}`);
    }

    userKekMap.set(emailKey, kek);
    userSaltMap.set(emailKey, saltBuf);
    setCachedKEK(`user:${emailKey}`, kek);
    console.log(`[ImmichCrypto] Auto-provisioned & verified encryption key for ${email}`);
    return { email, kek, saltBuf, created: true };
  })();

  inflightUserKeyProvisions.set(emailKey, provisionPromise);
  try {
    return await provisionPromise;
  } finally {
    inflightUserKeyProvisions.delete(emailKey);
  }
}

export async function encryptFileInPlace(filepath: string, ownerIdOrEmail?: string | null): Promise<boolean> {
  if (!filepath || !existsSync(filepath)) return false;
  if (filepath.toLowerCase().endsWith('.xmp')) return false;

  const stat = await fsPromises.stat(filepath);
  if (!stat.isFile() || stat.size === 0) return false;
  if (await isImmcFile(filepath)) return false;

  const keyInfo = await ensureUserEncryptionKey(ownerIdOrEmail, filepath);
  if (!keyInfo) {
    throw new Error(`No encryption key available for ${filepath} (owner=${ownerIdOrEmail ?? 'unknown'})`);
  }

  const tmpPath = `${filepath}.${crypto.randomUUID().slice(0, 8)}.enc.tmp`;
  const bakPath = `${filepath}.${crypto.randomUUID().slice(0, 8)}.orig.bak`;

  try {
    await pipeline(createReadStream(filepath), createEncryptStream(keyInfo.kek, keyInfo.saltBuf), createWriteStream(tmpPath));

    const fd = await fsPromises.open(tmpPath, 'r');
    try {
      const hdrBuf = Buffer.alloc(HEADER_SIZE);
      await fd.read(hdrBuf, 0, HEADER_SIZE, 0);
      const parsed = parseHeader(hdrBuf);
      if (!parsed) {
        throw new Error(`Encrypted output failed IMMC header check: ${tmpPath}`);
      }
      unwrapDEK(keyInfo.kek, parsed.wrapIv, parsed.encDek, parsed.wrapTag);
    } finally {
      await fd.close();
    }

    await fsPromises.rename(filepath, bakPath);
    try {
      await fsPromises.rename(tmpPath, filepath);
      await fsPromises.utimes(filepath, stat.atime, stat.mtime);
      await fsPromises.unlink(bakPath).catch(() => {});
    } catch (swapErr) {
      if (existsSync(bakPath)) {
        await fsPromises.unlink(filepath).catch(() => {});
        await fsPromises.rename(bakPath, filepath).catch(() => {});
      }
      throw swapErr;
    }
    return true;
  } catch (err) {
    if (existsSync(tmpPath)) {
      await fsPromises.unlink(tmpPath).catch(() => {});
    }
    throw err;
  }
}

export async function getImmcPlainSize(filepath: string): Promise<number | null> {
  if (!(await isImmcFile(filepath))) return null;
  const stat = await fsPromises.stat(filepath);
  return getPlaintextLength(stat.size);
}

export async function resolveImmcBuffer(input: string | Buffer): Promise<string | Buffer> {
  if (typeof input !== 'string' || !isImmcFileSync(input)) {
    return input;
  }
  const encBuf = await fsPromises.readFile(input);
  const hdr = parseHeader(encBuf.subarray(0, HEADER_SIZE));
  if (!hdr) return input;
  const kek = await resolveKEKForHeader(hdr, input);
  if (!kek) {
    throw new Error(`KEK not available to decrypt ${input}`);
  }
  return decryptBuffer(encBuf, kek);
}

export async function withDecryptedTempFile<T>(
  input: string,
  fn: (plainPath: string) => Promise<T>,
): Promise<T> {
  if (!isImmcFileSync(input)) {
    return fn(input);
  }
  const ext = path.extname(input) || '.bin';
  const tempPath = path.join(os.tmpdir(), `immc_${crypto.randomUUID()}${ext}`);
  const decStream = createDecryptStream((header) => resolveKEKForHeader(header, input));
  await pipeline(createReadStream(input), decStream, createWriteStream(tempPath));
  try {
    return await fn(tempPath);
  } finally {
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {}
    }
  }
}
