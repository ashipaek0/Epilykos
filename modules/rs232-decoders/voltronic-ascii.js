'use strict';
/**
 * Voltronic / Axpert ASCII query protocol (PI30 family: Axpert, MPP Solar, Infinisolar and their rebadges such as the
 * SMS GS), protocol "voltronic-qpigs", 2400 baud 8N1.
 *
 * As in Voltronic's protocol documents (for example "Axpert MAX Communication Protocol"):
 *   request  command + two-byte CRC + CR             "QPIGS" B7 A9 0D
 *   reply    "(" + fields + two-byte CRC + CR        "(230.0 50.0 … 00010101 00 00 00520 110" hi lo 0D
 * The CRC is CRC-16/XMODEM over everything before it, high byte first, and Voltronic units avoid the bytes ( CR LF
 * in it by adding one; the framing is the same as Phocos's, so phocos-ascii.js does the arithmetic.
 *
 * A USB-serial adapter can leave a stray byte or two in front of a reply (when the port opens, or from noise), so a
 * reply is looked for from each "(" in what arrived. It counts only when its CRC checks out: a damaged line is never
 * read as data. "(NAK" means the inverter does not know the command (or did not understand it).
 *
 * Fields are split and mapped by modules/rs232.js, like the other ASCII profiles; this module only frames and checks.
 *
 * @module rs232-decoders/voltronic-ascii
 */
const phocos = require('./phocos-ascii');

const OPEN = 0x28;

/** The request for a command: its text, the CRC and CR. A trailing CR or LF in the profile's query is dropped. */
function encodeQuery(cmd) {
  return phocos.encodeQuery(cmd);
}

/** Where the whole, CRC-checked reply starts in `buffer` (it may follow stray bytes), or -1 when there is none yet. */
function frameStart(buffer) {
  if (!buffer || buffer.length < 5 || buffer[buffer.length - 1] !== 0x0d) return -1;
  for (let i = buffer.indexOf(OPEN); i !== -1; i = buffer.indexOf(OPEN, i + 1)) {
    if (phocos.isCompleteFrame(buffer.subarray(i))) return i;
  }
  return -1;
}

/** Is there one whole reply, with a CRC that checks out, at the end of `buffer`? */
function isCompleteFrame(buffer) {
  return frameStart(buffer) !== -1;
}

/**
 * The reply's text after "(" with the CRC and CR removed. Throws when there is no whole reply with a good CRC, and
 * when the inverter answered NAK, so a damaged or refused reply is never read as data.
 */
function unwrap(buffer) {
  const start = frameStart(buffer);
  if (start === -1) {
    const err = new Error(`Incomplete reply or bad CRC (${buffer ? buffer.length : 0} bytes)`);
    err.code = 'VOLTRONIC_BAD_FRAME';
    throw err;
  }
  const text = buffer.subarray(start + 1, buffer.length - 3).toString('ascii');
  if (text === 'NAK') {
    const err = new Error('The inverter answered NAK: it does not know or did not accept this command');
    err.code = 'VOLTRONIC_NAK';
    throw err;
  }
  return text;
}

/** A reply built the way a unit sends it, for tests and simulators. */
const frameReply = text => phocos.frameReply(text);

module.exports = { encodeQuery, frameStart, isCompleteFrame, unwrap, frameReply };
