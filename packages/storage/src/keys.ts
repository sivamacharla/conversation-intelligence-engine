const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** org/<organization>/<random>.upload: nothing of the file's name, and the owner is part of the key. */
export const UPLOAD_KEY = new RegExp(`^org/(${UUID})/${UUID}\\.upload$`);
/** Uploads stored before keys had an owner: a random name in the upload folder, saved as a full path. */
export const LEGACY_NAME = new RegExp(`^${UUID}\\.upload$`);

export function uploadKey(organizationId: string): string {
  const key = `org/${organizationId}/${crypto.randomUUID()}.upload`;
  if (!UPLOAD_KEY.test(key)) throw new RangeError('an upload key needs an organization id');
  return key;
}

/**
 * Whether a job of this organization may touch this key. A job row and its key are written together,
 * so this cannot fail in normal operation. If it ever does, a wrong row must not become a way to
 * read or delete another organization's upload.
 */
export function ownsKey(organizationId: string, key: string): boolean {
  const owner = UPLOAD_KEY.exec(key)?.[1];
  return owner === undefined ? LEGACY_NAME.test(key.split(/[\\/]/).at(-1) ?? '') && !key.startsWith('org/') : owner === organizationId;
}
