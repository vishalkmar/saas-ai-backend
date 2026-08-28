/**
 * A file that cannot be read, and why (module 14.08).
 *
 * ## Permanent by default
 *
 * A corrupt PDF is still corrupt in four minutes. A password-protected file
 * still needs a password. An `.xlsx` that is really a renamed `.zip` of holiday
 * photos will never become a spreadsheet.
 *
 * Every one of those is a bad file, not a bad moment, and the ingestion runner
 * treats `permanent` errors as final — one attempt, then `DEAD`, then the
 * customer is told. Retrying them three times over ten minutes wastes the
 * attempts that a genuinely transient failure (storage timing out, the scanner
 * restarting) actually needs.
 *
 * `permanent: false` is therefore the deliberate exception, for the rare
 * parsing failure that really is environmental.
 *
 * ## The message is read by the customer
 *
 * It is written on the data source row and shown on their screen, so it says
 * what is wrong with *their file* and what they can do — not what threw. Stack
 * traces go to the log; "This PDF is password-protected. Remove the password
 * and upload it again." goes to the person.
 */
export class ParseError extends Error {
  /**
   * @param {string} message      shown to the customer, verbatim
   * @param {object} [options]
   * @param {unknown} [options.cause]
   * @param {boolean} [options.permanent]
   * @param {object} [options.details]
   */
  constructor(message, { cause, permanent = true, details } = {}) {
    super(message, { cause });
    this.name = 'ParseError';
    this.permanent = permanent;
    this.expose = true;
    this.details = details;
  }
}

/**
 * Mark an ordinary `Error` as carrying a message written for the customer.
 *
 * Lower layers — the speech client, the ffmpeg wrapper, the zip reader — sit
 * *below* the parsers and cannot import `ParseError` without inverting the
 * dependency. They still produce the messages most worth showing: "set
 * STT_BASE_URL", "this video has no audio track", "install ffmpeg".
 *
 * Without a marker, `parseDocument` wraps them and replaces every one of those
 * with "This file could not be read", which sends an operator looking at the
 * customer's file for a problem that is in the deployment's configuration.
 *
 * @template {Error} E
 * @param {E} error
 * @param {{ permanent?: boolean }} [options]
 * @returns {E}
 */
export function exposeMessage(error, { permanent = true } = {}) {
  error.expose = true;
  error.permanent = permanent;
  return error;
}
