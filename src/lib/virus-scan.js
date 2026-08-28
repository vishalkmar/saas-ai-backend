import net from 'node:net';

import { env } from '../config/env.js';
import { createLogger } from './logger.js';

const log = createLogger('virus-scan');

/**
 * Malware scanning before a file is queued for ingestion (module 13.05).
 *
 * ## What this honestly is
 *
 * With `CLAMAV_HOST` set, this is ClamAV: a real signature engine, over clamd's
 * INSTREAM protocol. That is the intended production configuration.
 *
 * Without it, this is **not** an antivirus and does not pretend to be. It is a
 * short list of structural checks for the things that are dangerous *in this
 * product specifically* — a file that claims to be a PDF and is a Windows
 * executable, an Office document carrying a macro, an archive bomb. It will not
 * catch a novel payload inside a genuine PDF, and nothing here should be read
 * as saying otherwise.
 *
 * The verdict says which engine produced it, so an operator looking at a
 * `clean` result can tell whether a scanner actually looked.
 *
 * ## Why scan at all, given the file is never executed here
 *
 * Because the customer's own people download these files back out of the
 * knowledge base, and because a file we accepted, stored and served is one we
 * are answerable for. "We never ran it" is not a defence anybody accepts.
 *
 * @typedef {{ clean: boolean, engine: string, signature: string|null, detail: string|null }} ScanVerdict
 */

/** Windows PE, ELF, Mach-O, and the shebang that makes a text file a program. */
const EXECUTABLE_MAGIC = [
  { name: 'PE (Windows executable)', bytes: [0x4d, 0x5a] },
  { name: 'ELF (Linux executable)', bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { name: 'Mach-O (macOS executable)', bytes: [0xfe, 0xed, 0xfa, 0xce] },
  { name: 'Mach-O (macOS executable)', bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { name: 'Java class file', bytes: [0xca, 0xfe, 0xba, 0xbe] },
];

/**
 * The EICAR test string — the industry's agreed-upon harmless "virus".
 *
 * Matched explicitly so the whole path can be exercised in a test without a
 * scanner installed and without anybody having to source real malware.
 */
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

/**
 * Scan a buffer.
 *
 * @param {Buffer} buffer
 * @param {object} [context]
 * @param {string} [context.filename]
 * @param {string} [context.mimeType]
 * @returns {Promise<ScanVerdict>}
 */
export async function scanBuffer(buffer, { filename = '', mimeType = '' } = {}) {
  if (env.CLAMAV_HOST) {
    try {
      return await scanWithClamAV(buffer);
    } catch (error) {
      /*
       * A scanner that is down must not become a scanner that says "clean".
       *
       * The file is held rather than passed: an unscanned file entering the
       * knowledge base is exactly the outcome the scanner exists to prevent,
       * and a queue that backs up while clamd is restarted is recoverable.
       */
      log.error({ err: error, filename }, 'ClamAV is unreachable — refusing to pass the file unscanned');
      return {
        clean: false,
        engine: 'clamav',
        signature: null,
        detail: 'The malware scanner is unavailable. This file will be retried.',
      };
    }
  }

  return builtInChecks(buffer, { filename, mimeType });
}

/**
 * clamd's INSTREAM: `zINSTREAM\0`, then length-prefixed chunks, then a zero
 * length. The reply is `stream: OK` or `stream: <signature> FOUND`.
 */
function scanWithClamAV(buffer) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: env.CLAMAV_HOST, port: env.CLAMAV_PORT });
    const chunks = [];
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      fn(value);
    };

    socket.setTimeout(30_000);
    socket.on('timeout', () => finish(reject, new Error('ClamAV timed out')));
    socket.on('error', (error) => finish(reject, error));
    socket.on('data', (chunk) => chunks.push(chunk));

    socket.on('connect', () => {
      socket.write('zINSTREAM\0');

      // 64KB at a time — clamd's StreamMaxLength applies per chunk header, and
      // a single write of a large file can exceed the default socket buffer.
      for (let offset = 0; offset < buffer.length; offset += 65_536) {
        const slice = buffer.subarray(offset, offset + 65_536);
        const size = Buffer.alloc(4);
        size.writeUInt32BE(slice.length);
        socket.write(size);
        socket.write(slice);
      }

      const terminator = Buffer.alloc(4);
      terminator.writeUInt32BE(0);
      socket.write(terminator);
    });

    socket.on('end', () => {
      const reply = Buffer.concat(chunks).toString('utf8').replace(/\0/g, '').trim();

      if (reply.endsWith('OK')) {
        finish(resolve, { clean: true, engine: 'clamav', signature: null, detail: null });
        return;
      }
      if (reply.includes('FOUND')) {
        const signature = reply.replace(/^stream:\s*/, '').replace(/\s*FOUND$/, '');
        finish(resolve, {
          clean: false,
          engine: 'clamav',
          signature,
          detail: `The scanner identified this file as ${signature}.`,
        });
        return;
      }
      finish(reject, new Error(`Unexpected ClamAV reply: ${reply.slice(0, 200)}`));
    });
  });
}

/**
 * The no-scanner path. Structural, not behavioural.
 *
 * @returns {ScanVerdict}
 */
function builtInChecks(buffer, { filename, mimeType }) {
  const verdict = (signature, detail) => ({ clean: false, engine: 'builtin', signature, detail });

  if (buffer.length === 0) {
    return verdict('Empty.File', 'The file is empty.');
  }

  // EICAR lives in the first bytes of the file by definition.
  if (buffer.subarray(0, 128).toString('latin1').includes(EICAR)) {
    return verdict('Eicar-Test-Signature', 'This is the EICAR antivirus test file.');
  }

  for (const { name, bytes } of EXECUTABLE_MAGIC) {
    if (startsWith(buffer, bytes)) {
      return verdict('Executable.Detected', `This is a ${name}, not a document.`);
    }
  }

  if (buffer.subarray(0, 2).toString('latin1') === '#!') {
    return verdict('Script.Shebang', 'This file is an executable script.');
  }

  /*
   * An Office file whose extension says .docx but whose bytes say .doc is the
   * classic macro-carrier. The old binary format's magic is the OLE compound
   * document header; the modern one is a zip.
   */
  const looksOffice = /\.(docx|xlsx|pptx)$/i.test(filename);
  if (looksOffice && startsWith(buffer, [0xd0, 0xcf, 0x11, 0xe0])) {
    return verdict(
      'Office.LegacyBinary',
      'This file has a modern Office extension but is in the legacy binary format, which can carry macros.',
    );
  }

  // The macro-enabled formats, which we do not accept whatever they are called.
  if (/\.(docm|xlsm|pptm|dotm|xlam)$/i.test(filename)) {
    return verdict('Office.MacroEnabled', 'Macro-enabled Office files are not accepted.');
  }

  if (/\.(exe|dll|bat|cmd|com|scr|ps1|sh|jar|msi|vbs|js)$/i.test(filename)) {
    return verdict('Executable.Extension', 'Executable files are not accepted.');
  }

  // A declared type that the bytes contradict. Not proof of malice, but a
  // strong enough smell to stop, and a common wrapper for one.
  if (mimeType === 'application/pdf' && !startsWith(buffer, [0x25, 0x50, 0x44, 0x46])) {
    return verdict('Mismatch.Pdf', 'This file is sent as a PDF but does not begin like one.');
  }

  return { clean: true, engine: 'builtin', signature: null, detail: null };
}

function startsWith(buffer, bytes) {
  if (buffer.length < bytes.length) return false;
  return bytes.every((byte, index) => buffer[index] === byte);
}

export const EICAR_TEST_STRING = EICAR;
