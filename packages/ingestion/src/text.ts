const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Canonical text form used for hashing, redaction and storage:
 * well-formed UTF-16 (lone surrogates, which Postgres rejects, become U+FFFD), NFC, LF line
 * endings, no control characters (other than LF), no bidi overrides or zero-width spaces, tabs as
 * spaces, no trailing spaces, trimmed.
 */
export function normalizeText(input: string): string {
  return (
    input
      .replace(LONE_SURROGATE, '\uFFFD')
      .normalize('NFC')
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .replace(/[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
      // Unicode noncharacters (not for interchange; the redactor uses U+FDD0-U+FDEF internally).
      .replace(/[\uFDD0-\uFDEF\uFFFE\uFFFF]/g, '')
      .replace(/\t/g, ' ')
      .replace(/[ \u00A0]+$/gm, '')
      .trim()
  );
}

export function collapseWhitespace(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}
