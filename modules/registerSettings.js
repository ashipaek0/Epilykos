'use strict';
/**
 * Settings kept in ordinary Modbus holding registers, for any profile that lists them (writable_registers) and is not a
 * LuxPower one (modules/dongle/luxpowerSettings.js has those). Used for a wired RS-485 device and for a Solarman stick.
 *
 * A profile that lists settings also says what the device must identify as (`identity`): another model can answer on the
 * same addresses and mean something else by them, so nothing is written to a device that reports anything different.
 *
 * A change reads the identity and the current value, checks the new value, writes only the setting's own bits, and reads
 * the register back. A write whose answer was lost is reported as "may have been sent", and is never tried again.
 *
 * An entry has { name, label, description, register, kind } and, by kind:
 *   value      { unit, min, max, step, scale, below, above }   below / above: names of settings it must stay under / over
 *   enum       { options: { "0": "Off", ... }, mask }
 *   bitfield   { mask }                                        a switch: the bits that are set when it is on
 *   time_hhmm  { step_minutes }   a time of day held as the decimal number HHMM (7:30 is 730)
 *
 * The device is reached through `client`: { read(address) → word, write(address, word) }.
 */

const addressOf = w => Number(w.register);
const WORD = 0xFFFF;
const TYPE = { value: 'number', enum: 'select', bitfield: 'switch', time_hhmm: 'time' };
const kindOf = w => w.kind || 'value';
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** The bits of the register that belong to the setting. */
function maskOf(w) { return kindOf(w) === 'bitfield' || kindOf(w) === 'enum' ? (w.mask || WORD) : WORD; }

/** True when a profile's settings are handled here. */
function handles(profile) {
  return !!(profile && profile.protocol !== 'luxpower-tcp' && profile.identity && profile.capabilities && profile.capabilities.write === true
    && Array.isArray(profile.writable_registers) && profile.writable_registers.length);
}

/** A setting as the Controls page lists it before the device has been read: not changeable yet. */
function descriptor(w) {
  const out = {
    type: TYPE[kindOf(w)], name: w.name, label: w.label || w.name, description: w.description || '', unit: w.unit || '',
    register: w.register, register_type: 'holding', register_setting: true,
    writable: false, blockedReason: 'Read the device to check its model and the current value',
  };
  if (out.type === 'number') Object.assign(out, { min: w.min, max: w.max, step: w.step, scale: w.scale || 1 });
  if (out.type === 'time' && w.step_minutes) out.step = w.step_minutes * 60;   // a time box counts in seconds
  if (out.type === 'select') Object.assign(out, { allowed: Object.keys(w.options).map(Number), labels: w.options });
  return out;
}

/** A register word as the setting's value: a number, a choice's number, true/false, or 'HH:MM'. */
function decode(w, word) {
  const kind = kindOf(w);
  if (kind === 'bitfield') return (word & w.mask) === w.mask;
  if (kind === 'enum') return word & maskOf(w);
  if (kind === 'time_hhmm') return `${String(Math.floor(word / 100)).padStart(2, '0')}:${String(word % 100).padStart(2, '0')}`;
  return Math.round(word * (w.scale || 1) * 1e6) / 1e6;
}

/** A value as the setting's bits of the register. Throws, with words for the user, when it is not one it can take. */
function encode(w, value) {
  const kind = kindOf(w);
  if (kind === 'bitfield') {
    if (typeof value !== 'boolean') throw new Error('Choose On or Off');
    return value ? w.mask : 0;
  }
  if (kind === 'time_hhmm') {
    if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error('Use HH:MM from 00:00 to 23:59');
    if (w.step_minutes && Number(value.slice(3)) % w.step_minutes) throw new Error(`Must be in steps of ${w.step_minutes} minutes`);
    return Number(value.replace(':', ''));
  }
  // Cards and automations send numbers as text.
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (kind === 'enum') {
    if (!Number.isInteger(n) || !has(w.options, String(n))) throw new Error(`Choose one of: ${Object.values(w.options).join(', ')}`);
    return n;
  }
  const unit = w.unit ? ` ${w.unit}` : '';
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error('Enter a number');
  if (n < w.min || n > w.max) throw new Error(`Must be between ${w.min} and ${w.max}${unit}`);
  const steps = (n - w.min) / w.step;
  if (Math.abs(steps - Math.round(steps)) > 1e-6) throw new Error(`Must be in steps of ${w.step}${unit}`);
  return Math.round(n / (w.scale || 1));
}

/** Whether a word holds something this setting can mean. A number or time set on the panel may sit between two steps. */
function inRange(w, word) {
  const v = decode(w, word);
  if (kindOf(w) === 'value') return v >= w.min && v <= w.max;
  if (kindOf(w) === 'bitfield') return (word & w.mask) === 0 || v;
  if (kindOf(w) === 'time_hhmm') return word % 100 < 60 && word < 2400;
  try { return encode(w, v) === (word & maskOf(w)); } catch { return false; }
}

/** Why this device must not be written to, or null when it is the kind the profile is for. */
async function identityRefusal(client, profile) {
  const { register, allowed, name } = profile.identity;
  const word = await client.read(Number(register));
  return has(allowed, String(word)) ? null
    : `This device reports type ${word}, not ${name}. Its registers may mean something else, so its settings can't be changed from here.`;
}

/** A setting's current value, and whether it can be changed on this device (and why not). */
async function read(client, profile, w) {
  const refusal = await identityRefusal(client, profile);
  const raw = await client.read(addressOf(w));
  const valid = inRange(w, raw);
  const blockedReason = refusal || (valid ? null : `The device reports ${raw} here, which this setting can't be. It may not mean the same on your model.`);
  return { value: decode(w, raw), raw, inRange: valid, writable: !blockedReason, blockedReason };
}

const list = v => (v === undefined || v === null ? [] : [].concat(v));

/** Refusal when the new value crosses a setting it has to stay under or over, else null. */
async function relationRefusal(client, profile, w, target) {
  for (const [names, ok, word] of [[list(w.below), (a, b) => a < b, 'below'], [list(w.above), (a, b) => a > b, 'above']]) {
    for (const name of names) {
      const other = profile.writable_registers.find(o => o.name === name);
      const v = decode(other, await client.read(addressOf(other)));
      if (!ok(target, v)) return `Must be ${word} ${other.label} (${v}${other.unit ? ' ' + other.unit : ''})`;
    }
  }
  return null;
}

/**
 * Changes a setting and reads it back.
 * @param {object} p  { value, expected }   expected: the value the caller last saw; leave out to skip that check
 * @param {function} mayWrite  asked just before the write, so switching changes off while reading still stops it
 */
async function change(client, profile, w, { value, expected }, mayWrite = () => true) {
  let bits;
  try { bits = encode(w, value); } catch (e) { return { success: false, error: e.message }; }

  const now = await read(client, profile, w);
  const before = now.value;
  if (!now.writable) return { success: false, before, error: now.blockedReason };
  if (expected !== undefined && expected !== null && expected !== '' && String(expected) !== String(now.value)) {
    return { success: false, before, current: now.value, error: `It changed since you looked: it is now ${now.value}${w.unit ? ' ' + w.unit : ''}. Check it and try again.` };
  }
  const word = (now.raw & ~maskOf(w) & WORD) | bits;   // the register's other bits as they were
  if (word === now.raw) return { success: true, before, value: now.value, unchanged: true };
  const crossed = await relationRefusal(client, profile, w, decode(w, word));
  if (crossed) return { success: false, before, error: crossed };
  if (!mayWrite()) return { success: false, before, error: 'Changing device settings was turned off' };

  // From here an error doesn't say whether the device took the change.
  try { await client.write(addressOf(w), word); }
  catch (e) {
    // The device's own refusal (a Modbus exception) is the one certain answer.
    if (/modbus exception/i.test(e.message)) return { success: false, before, error: `The device refused the change (${e.message})` };
    return { success: false, before, written: true, status: 'sent_unverified', error: `The change may have been sent: ${e.message}. Read it again before trying again.` };
  }
  let back;
  try { back = await client.read(addressOf(w)); }
  catch (e) { return { success: false, before, written: true, status: 'sent_unverified', error: `The change was sent, but reading it back failed (${e.message}). Read it again to check.` }; }
  if (back !== word) {
    return { success: false, before, written: true, status: 'mismatch', value: decode(w, back), error: `The device now reports ${decode(w, back)}${w.unit ? ' ' + w.unit : ''}, not the new value. It may have refused or limited it.` };
  }
  return { success: true, before, value: decode(w, back), status: 'verified' };
}

module.exports = { TYPE, handles, descriptor, decode, encode, inRange, read, change };
