#!/usr/bin/env node
/** Creates the bucket for the storage tests on a local S3-compatible server (docs/DEPLOYMENT.md). Never for AWS. */
import { createRequire } from 'node:module';
const { S3Client, CreateBucketCommand } = createRequire(new URL('../packages/storage/package.json', import.meta.url))('@aws-sdk/client-s3');
const endpoint = process.env.CIE_S3_TEST_ENDPOINT ?? 'http://127.0.0.1:8333';
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(endpoint)) throw new Error('only a server on this machine');
const client = new S3Client({ region: 'us-east-1', endpoint, forcePathStyle: true, maxAttempts: 10, credentials: { accessKeyId: 'cie_local_setup', secretAccessKey: 'cie_local_dev_only' } });
await client.send(new CreateBucketCommand({ Bucket: 'cie-uploads' })).catch((error) => {
  if (!/BucketAlready/.test(error.name)) throw error;
});
console.log(`bucket cie-uploads is ready at ${endpoint}`);
