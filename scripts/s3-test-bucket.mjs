#!/usr/bin/env node
/**
 * Prepares a local S3-compatible server for the storage tests (docs/DEPLOYMENT.md). Never for AWS.
 * A fresh server creates a bucket well before it can store anything: its first file can take ten
 * seconds or fail. So this waits until a file has been stored, and fails if that never happens.
 */
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
const { S3Client, CreateBucketCommand, DeleteObjectCommand, PutObjectCommand } = createRequire(new URL('../packages/storage/package.json', import.meta.url))('@aws-sdk/client-s3');
const endpoint = process.env.CIE_S3_TEST_ENDPOINT ?? 'http://127.0.0.1:8333';
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(endpoint)) throw new Error('only a server on this machine');
const client = new S3Client({ region: 'us-east-1', endpoint, forcePathStyle: true, maxAttempts: 1, requestHandler: { requestTimeout: 20_000, throwOnRequestTimeout: true }, credentials: { accessKeyId: 'cie_local_setup', secretAccessKey: 'cie_local_dev_only' } });
const probe = { Bucket: 'cie-uploads', Key: 'ready' };

const started = Date.now();
for (;;) {
  try {
    await client.send(new CreateBucketCommand({ Bucket: probe.Bucket })).catch((error) => {
      if (!/BucketAlready/.test(error.name)) throw error;
    });
    await client.send(new PutObjectCommand({ ...probe, Body: 'x' }));
    await client.send(new DeleteObjectCommand(probe));
    break;
  } catch (error) {
    if (Date.now() - started > 120_000) throw new Error(`the server at ${endpoint} stored nothing within two minutes`, { cause: error });
    await sleep(1_000);
  }
}
console.log(`bucket ${probe.Bucket} at ${endpoint} stores files, after ${Math.round((Date.now() - started) / 1000)} s`);
