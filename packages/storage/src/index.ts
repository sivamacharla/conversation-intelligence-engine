/**
 * Upload storage behind one interface: a private folder, or a private S3-compatible bucket. Nothing
 * here hands out links; objects are read only by this application's own services.
 */
export { createStore, storageConfigFromEnv, type StorageConfig } from './config';
export { ownsKey, uploadKey } from './keys';
export { LocalStore } from './local';
export { S3Store, type S3StoreConfig } from './s3';
export { readVerified, verify } from './stream';
export { ObjectMissingError, ObjectTooLargeError, StorageIntegrityError, StorageUnavailableError, type ObjectStore, type PutOptions, type PutResult, type StoredObject } from './types';
