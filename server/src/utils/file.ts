import { NotFoundException, StreamableFile } from '@nestjs/common';
import { NextFunction, Response } from 'express';
import { access, constants } from 'node:fs/promises';
import fsPromises from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { promisify } from 'node:util';
import { CacheControl } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ImmichReadStream } from 'src/repositories/storage.repository.js';
import {
  DecryptedRangeStream,
  getPlaintextLength,
  isImmcFile,
  parseRange,
  resolveKEKForHeader,
} from 'src/utils/immich-crypto.js';
import { onRouteError } from 'src/utils/logger.js';

export function getFileNameWithoutExtension(path: string): string {
  return basename(path, getFilenameExtension(path));
}

export function getFilenameExtension(path: string) {
  const extension = extname(path);
  if (!extension && path.startsWith('.') && !path.includes('.', 1)) {
    return path;
  }
  return extension;
}

export function getLivePhotoMotionFilename(stillName: string, motionName: string) {
  return getFileNameWithoutExtension(stillName) + getFilenameExtension(motionName);
}

export class ImmichFileResponse {
  public readonly path!: string;
  public readonly contentType!: string;
  public readonly cacheControl!: CacheControl;
  public readonly fileName?: string;

  constructor(response: ImmichFileResponse) {
    Object.assign(this, response);
  }
}
type SendFile = Parameters<Response['sendFile']>;
type SendFileOptions = SendFile[1];

const cacheControlHeaders: Record<CacheControl, string | null> = {
  [CacheControl.PrivateWithCache]:
    'private, max-age=86400, no-transform, stale-while-revalidate=2592000, stale-if-error=2592000',
  [CacheControl.PrivateWithoutCache]: 'private, no-cache, no-transform',
  [CacheControl.None]: null, // falsy value to prevent adding Cache-Control header
};

export const sendFile = async (
  res: Response,
  next: NextFunction,
  handler: () => Promise<ImmichFileResponse> | ImmichFileResponse,
  logger: LoggingRepository,
): Promise<void> => {
  // promisified version of 'res.sendFile' for cleaner async handling
  const _sendFile = (path: string, options: SendFileOptions) =>
    promisify<string, SendFileOptions>(res.sendFile).bind(res)(path, options);

  try {
    const file = await handler();

    await access(file.path, constants.R_OK);

    const cacheControlHeader = cacheControlHeaders[file.cacheControl];
    if (cacheControlHeader) {
      // set the header to Cache-Control
      res.header('Cache-Control', cacheControlHeader);
    }

    res.header('Content-Type', file.contentType);
    if (file.fileName) {
      res.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
    }

    if (await isImmcFile(file.path)) {
      const stat = await fsPromises.stat(file.path);
      const plainLength = getPlaintextLength(stat.size);
      res.header('Accept-Ranges', 'bytes');

      const rangeHeader = (res.req?.headers?.range as string | undefined) || undefined;
      const range = parseRange(rangeHeader, plainLength);

      if (range && 'invalid' in range && range.invalid) {
        res.status(416);
        res.header('Content-Range', `bytes */${plainLength}`);
        res.end();
        return;
      }

      const start = range ? range.start : 0;
      const end = range ? range.end : plainLength - 1;
      if (range) {
        res.status(206);
        res.header('Content-Range', `bytes ${start}-${end}/${plainLength}`);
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
        logger?.error(`[DecryptedRangeStream Error] ${err.message}`);
        if (!res.headersSent) res.status(500).end();
        else res.destroy(err);
      });
      const destroyStream = () => {
        if (!stream.destroyed) {
          stream.destroy();
        }
      };
      res.on('close', destroyStream);
      res.on('error', destroyStream);
      res.req?.on('close', destroyStream);
      res.req?.on('aborted', destroyStream);
      stream.pipe(res);
      return;
    }

    return await _sendFile(file.path, { dotfiles: 'allow' });
  } catch (error: Error | any) {
    const { canWrite } = onRouteError(undefined, res, error, logger);
    if (canWrite) {
      next(new NotFoundException());
    }
  }
};

export const asStreamableFile = ({ stream, type, disposition, length }: ImmichReadStream) => {
  return new StreamableFile(stream, { type, disposition, length });
};
