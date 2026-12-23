import { setVariables } from '@cie/contracts';
import { z } from 'zod';
import { LocalStore } from './local';
import { S3Store, type S3StoreConfig } from './s3';
import type { ObjectStore } from './types';

const Env = z.object({
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  INGEST_STORAGE_DIR: z.string().min(1).optional(),
  S3_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).optional(),
  S3_REGION: z.string().regex(/^[a-z0-9-]{2,32}$/).optional(),
  S3_PREFIX: z.string().regex(/^(?:[A-Za-z0-9_-]+\/)*$/).optional(),
  S3_ENDPOINT: z.url().optional(),
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('false'),
  S3_KMS_KEY_ID: z.string().max(256).optional(),
});

export type StorageConfig = { driver: 'local'; dir: string; explicit: boolean } | ({ driver: 's3' } & Omit<S3StoreConfig, 'credentials'>);

/**
 * Local unless S3 is chosen and completely configured; a missing setting is named. There is no
 * setting for access keys: on AWS the task role is used, elsewhere the standard AWS variables.
 */
export function storageConfigFromEnv(env: NodeJS.ProcessEnv, defaultDir: string): StorageConfig {
  const parsed = Env.safeParse(setVariables(env));
  if (!parsed.success) throw new Error(`Invalid storage configuration: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  const e = parsed.data;
  if (e.STORAGE_DRIVER === 'local') return { driver: 'local', dir: e.INGEST_STORAGE_DIR ?? defaultDir, explicit: e.INGEST_STORAGE_DIR !== undefined };
  const missing = (['S3_BUCKET', 'S3_REGION'] as const).filter((k) => !e[k]);
  if (missing.length) throw new Error(`STORAGE_DRIVER=s3 needs ${missing.join(' and ')}`);
  return { driver: 's3', bucket: e.S3_BUCKET!, region: e.S3_REGION!, forcePathStyle: e.S3_FORCE_PATH_STYLE === 'true', ...(e.S3_PREFIX ? { prefix: e.S3_PREFIX } : {}), ...(e.S3_ENDPOINT ? { endpoint: e.S3_ENDPOINT } : {}), ...(e.S3_KMS_KEY_ID ? { kmsKeyId: e.S3_KMS_KEY_ID } : {}) };
}

export function createStore(config: StorageConfig): ObjectStore {
  if (config.driver === 'local') return new LocalStore(config.dir);
  const { driver: _driver, ...s3 } = config;
  return new S3Store(s3);
}
