"""
Epilykos Bluetooth LE helper.

A long-lived child process owned by modules/ble.js. It talks to the host's
BlueZ over the system D-Bus socket (bleak), so the container needs neither
host networking nor privileged mode — only /run/dbus mounted.

Protocol: one JSON object per line.
  stdin  <- {"id": 1, "cmd": "scan", "args": {...}}
  stdout -> {"id": 1, "ok": true, "result": ...}
            {"id": 1, "ok": false, "error": "...", "code": "..."}
The first stdout line is {"event": "ready", ...}. Logs go to stderr.

Commands run one at a time: a single adapter cannot scan and connect
reliably in parallel.

Commands
  status                      adapter / D-Bus / library availability
  scan        {timeout, all}  discover devices; BMS types identified via aiobmsble
  read_bms    {address, timeout}             one aiobmsble sample, flattened to numbers,
                              plus "__kind" (the aiobmsble module, e.g. jbd_bms)
                              and, for a JK pack, "__jk" (model, versions, alarm bits)
  modbus      {address, write_uuid, notify_uuid, frame, timeout}
                              send one Modbus-RTU frame over a GATT write/notify
                              pair and return the complete response frame (hex)
  gatt_read   {address, reads: [{service, characteristic}], timeout}
                              read characteristics (read-only devices that expose
                              live values directly, e.g. Phocos Any-Grid)
  bms_switch  {address, bms_type, switch, on, charge_on, discharge_on, timeout}
                              turn a JBD or JK pack's charging or discharging
                              on/off; returns the type
  jk_settings {address, write, timeout}
                              a JK pack's settings; with write ({command, length,
                              value, model, software}) it changes one first
  disconnect  {address}       drop cached connections for one device
  disconnect_all
"""
import asyncio
import json
import logging
import os
import sys
import time
import math
import importlib.util as _importlib_util
from pathlib import Path as _Path
_spec = _importlib_util.spec_from_file_location("phocos_settings", _Path(__file__).with_name("phocos_settings.py"))
_phocos = _importlib_util.module_from_spec(_spec)
_spec.loader.exec_module(_phocos)
catalogue = _phocos.catalogue

logging.basicConfig(
    stream=sys.stderr,
    level=os.getenv("BLE_LOG_LEVEL", "WARNING").upper(),
    format="%(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("ble-helper")

DBUS_SOCKET = os.getenv("DBUS_SYSTEM_BUS_ADDRESS", "unix:path=/run/dbus/system_bus_socket")
SEEN_TTL = float(os.getenv("BLE_SEEN_TTL", "600"))  # reuse a scan result for 10 min
KEEP_ALIVE = os.getenv("BLE_KEEP_ALIVE", "true").lower() not in ("0", "false", "no")
# Bluetooth links (inverters and BMS packs) kept open at once. modules/ble.js
# sets one per configured Bluetooth device (up to 3): with a single link, two
# inverters meant a disconnect and a reconnect on every poll, which wore the
# Pi 3B's Bluetooth down until its adapter disappeared. Connecting while other
# links are open can be unreliable on some adapters ("device disappeared",
# GATT error 14), so after CROWDED_FAILURES such failures in a row the helper
# goes back to one link at a time (_single) until it restarts.
MAX_LINKS = max(1, int(os.getenv("BLE_MAX_LINKS", "1") or 1))
CROWDED_FAILURES = 2
_single = False
_crowded = 0
MAX_DEVICES = 256  # scan results kept in memory


class HelperError(Exception):
    def __init__(self, message, code="error"):
        super().__init__(message)
        self.code = code


# ---------------------------------------------------------------------------
# Pure helpers (no Bluetooth imports — covered by --self-test)
# ---------------------------------------------------------------------------

def norm_address(address):
    if not isinstance(address, str):
        raise HelperError("address required", "bad_request")
    addr = address.strip().upper()
    parts = addr.split(":")
    if len(parts) != 6 or not all(len(p) == 2 and all(c in "0123456789ABCDEF" for c in p) for p in parts):
        raise HelperError(f"invalid Bluetooth address: {address!r}", "bad_request")
    return addr


def _num(v):
    """int/float/bool/IntEnum -> JSON number; anything else -> None."""
    if isinstance(v, bool):
        return 1 if v else 0
    if isinstance(v, (int, float)):
        if isinstance(v, float) and v != v:  # NaN
            return None
        return int(v) if isinstance(v, int) else v
    return None


def flatten_sample(sample):
    """aiobmsble BMSSample -> flat {key: number}.

    Scalars keep their aiobmsble names (voltage, current, battery_level, ...).
    Lists become numbered keys: cell_voltages -> cell_voltage_1.., temp_values
    -> temp_1.., packs -> pack_1_voltage... Non-numeric values are dropped.
    """
    out = {}
    if not isinstance(sample, dict):
        return out
    for key, val in sample.items():
        if key == "cell_voltages" and isinstance(val, (list, tuple)):
            for i, v in enumerate(val, 1):
                n = _num(v)
                if n is not None:
                    out[f"cell_voltage_{i}"] = n
        elif key == "temp_values" and isinstance(val, (list, tuple)):
            for i, v in enumerate(val, 1):
                n = _num(v)
                if n is not None:
                    out[f"temp_{i}"] = n
        elif key == "packs" and isinstance(val, (list, tuple)):
            for i, pack in enumerate(val, 1):
                for pk, pv in flatten_sample(pack).items():
                    out[f"pack_{i}_{pk}"] = pv
        else:
            n = _num(val)
            if n is not None:
                out[key] = n
    return out


def modbus_frame_length(buf, unit_id, fc):
    """Expected total length of a Modbus-RTU response in buf, or None if more
    bytes are needed. Leading bytes that cannot start the response are the
    caller's job to strip (see modbus_sync)."""
    if len(buf) < 2:
        return None
    rfc = buf[1]
    if rfc & 0x80:
        return 5
    if rfc in (0x01, 0x02, 0x03, 0x04):
        if len(buf) < 3:
            return None
        return 3 + buf[2] + 2
    if rfc in (0x05, 0x06, 0x0F, 0x10):
        return 8
    return None


def modbus_sync(buf, unit_id, fc):
    """Drop leading bytes until buf starts with <unit_id><fc or fc|0x80>."""
    i = 0
    while i + 1 < len(buf):
        if buf[i] == unit_id and (buf[i + 1] & 0x7F) == fc:
            break
        i += 1
    else:
        # keep a trailing unit_id byte, it may be the start of the frame
        i = len(buf) - 1 if buf and buf[-1] == unit_id else len(buf)
    return buf[i:]


def lux_frame_length(buf):
    """Total length of the Luxpower frame at the start of buf (A1 1A,
    frame_len u16 LE at offset 4, total = frame_len + 6), or None if more
    bytes are needed. A marker with an absurd length is dropped by lux_sync."""
    if len(buf) < 6:
        return None
    return int.from_bytes(buf[4:6], "little") + 6


def lux_sync(buf):
    """Drop leading bytes until buf starts with a plausible A1 1A frame."""
    while True:
        i = buf.find(b"\xA1\x1A")
        if i < 0:
            return buf[-1:] if buf and buf[-1] == 0xA1 else bytearray()
        buf = buf[i:]
        if len(buf) < 6 or 22 <= lux_frame_length(buf) <= 0x2000:
            return buf
        buf = buf[2:]


def lux_matches(frame, request):
    """True when frame answers request: response action, same dev_fn, start
    register and inverter serial. The dongle also pushes unsolicited frames
    over the same characteristic; those do not match and are skipped."""
    return (len(frame) >= 35 and frame[20] == 0x01 and frame[21] == request[21]
            and frame[22:32] == request[22:32] and frame[32:34] == request[32:34])


# ---------------------------------------------------------------------------
# Bluetooth state
# ---------------------------------------------------------------------------

_seen = {}         # address -> (BLEDevice, AdvertisementData, monotonic ts)
_bms = {}          # address -> aiobmsble BMS instance (kept alive)
_gatt = {}         # address -> GattLink


def jbd_write_frame(register, data):
    """JBD write: DD 5A reg len data crc(2, big-endian: 0x10000 - sum) 77."""
    body = bytes([register, len(data)]) + bytes(data)
    crc = (0x10000 - sum(body)) & 0xFFFF
    return b"\xdd\x5a" + body + crc.to_bytes(2, "big") + b"\x77"


def jbd_reply(buf, register):
    """(status, end) for a complete JBD reply to register in buf, else None.
    Reply: DD reg status len data crc(2) 77; status 0 = accepted."""
    start = buf.find(bytes([0xDD, register]))
    if start < 0 or len(buf) < start + 4:
        return None
    end = start + 4 + buf[start + 3] + 3
    if len(buf) < end:
        return None
    if buf[end - 1] != 0x77:
        return (-1, end)
    return (buf[start + 2], end)


def jk_command_frame(cmd, value=b""):
    """JK BLE command (JK02): AA 55 90 EB cmd len value(<=13, zero padded) sum."""
    if len(value) > 13:
        raise HelperError("JK value too long", "bad_request")
    frame = b"\xaa\x55\x90\xeb" + bytes([cmd, len(value)]) + bytes(value) + bytes(13 - len(value))
    return frame + bytes([sum(frame) & 0xFF])


# JK02 registers for the charging / discharging switches (value 1 on, 0 off).
JK_SWITCH_REGISTER = {"charge": 0x1D, "discharge": 0x1E}
JK_SETTLE_S = 1.5  # pause after each JK command (the pack answers with its own frames)
BMS_KINDS = {"jbd_bms": "jbd", "jikong_bms": "jk"}

# JK02 frames: 55 AA EB 90, type, counter, data, sum; 300 bytes. Types: 1 settings, 2 readings, 3 device info.
JK_HEAD = b"\x55\xaa\xeb\x90"
JK_ACK = b"\xaa\x55\x90\xeb\xc8\x01"  # then the status: 1 accepted, 0 refused
JK_FRAME = 300
JK_ACK_S = 1.5    # an answer to a command normally takes under 0.5 s
JK_STORE_S = 0.5  # from a change to asking for the settings again
JK_ASK_S = 4.0    # a whole frame, before asking again
JK_GAP_S = 0.3    # after a frame, before the next command
_jk_info = {}     # address -> (connection object the info came from, info, tries, object tried)


def jk_frame(buf, kind):
    """The newest whole frame of a type in the bytes received, or None. The Bluetooth module adds "AT\r\n" between
    notifications, so a frame that does not add up is tried again without it."""
    buf = bytes(buf)
    for data in (buf, buf.replace(b"AT\r\n", b"")):
        at = data.rfind(JK_HEAD)
        while at >= 0:
            frame = data[at:at + JK_FRAME]
            if len(frame) == JK_FRAME and frame[4] == kind and sum(frame[:-1]) & 0xFF == frame[-1]:
                return frame
            at = data.rfind(JK_HEAD, 0, at)
    return None


def jk_ack(buf):
    """The status in the newest acknowledgement received, or None."""
    buf = bytes(buf)
    at = buf.rfind(JK_ACK)
    while at >= 0:
        frame = buf[at:at + 20]
        if len(frame) == 20 and sum(frame[:-1]) & 0xFF == frame[-1]:
            return frame[6]
        at = buf.rfind(JK_ACK, 0, at)
    return None


def jk_info(frame):
    """What a device info frame says about the board. The frame also holds the pack's passwords, in plain text: only
    what is picked out here may leave this process."""
    def text(a, b):
        return frame[a:b].split(b"\0")[0].decode("ascii", "replace").strip()

    return {
        "model": text(6, 22), "hardware_version": text(22, 30), "software_version": text(30, 38),
        "power_on_count": int.from_bytes(frame[42:46], "little"),
        "commands": frame[150:182].hex(),  # bit N: the board takes command N; all zero on boards that don't say
        "times": frame[266:268].hex(),  # charge and float voltage time: the two settings that are kept in this frame
    }


def jk_alarm_bits(frame, software):
    """All the alarm bits of a readings frame: 32 from software 11 on, 16 before. (aiobmsble keeps 16.)"""
    try:
        major = int(str(software).split(".")[0])
    except ValueError:
        return None
    if len(frame) < JK_FRAME or frame[4] != 2:
        return None
    return int.from_bytes(frame[166:170] if major >= 11 else frame[136:138], "little")


def _remember(device, adv):
    _seen[device.address.upper()] = (device, adv, time.monotonic())
    if len(_seen) > MAX_DEVICES:
        oldest = sorted(_seen.items(), key=lambda kv: kv[1][2])[: len(_seen) - MAX_DEVICES]
        for addr, _ in oldest:
            _seen.pop(addr, None)


def _dbus_lost(low):
    """The D-Bus socket this process holds was closed under it: every call then ends in
    EOFError or "Bad file descriptor" within milliseconds, and only a new process helps."""
    return "eoferror" in low or "bad file descriptor" in low or "[errno 9]" in low or "broken pipe" in low


def _map_error(exc):
    """Turn bleak / D-Bus exceptions into a message a user can act on."""
    text = f"{type(exc).__name__}: {exc}"
    low = text.lower()
    if "accessdenied" in low or "access denied" in low or "not allowed to send" in low:
        return HelperError(
            "D-Bus denied access to BlueZ. Allow the container user in the host's BlueZ "
            "D-Bus policy (e.g. add the host 'bluetooth' group via group_add).",
            "dbus_denied",
        )
    if "no such file" in low or "connection refused" in low or ("could not connect" in low and "dbus" in low):
        return HelperError(
            "Cannot reach the system D-Bus. Mount /run/dbus into the container.",
            "no_dbus",
        )
    if "no bluetooth adapters" in low or ("adapter" in low and "not found" in low):
        return HelperError("No Bluetooth adapter found on the host.", "no_adapter")
    if "org.bluez" in low and ("serviceunknown" in low or "not provided" in low):
        return HelperError("BlueZ (bluetoothd) is not running on the host.", "no_bluez")
    if _dbus_lost(low):
        return HelperError(
            "The Bluetooth helper lost its connection to the host's D-Bus. It is restarted "
            "automatically; if it keeps happening, restart Bluetooth on the host "
            "(sudo systemctl restart bluetooth).",
            "dbus_lost",
        )
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError)):
        return HelperError("Bluetooth operation timed out", "timeout")
    if "unlikely_error" in low or "unlikely error" in low:
        return HelperError(
            "The device refused the request (GATT error 14). The link is reset and "
            "the next poll reconnects; if it keeps happening, close the vendor app "
            "on any phone connected to it.",
            "gatt_error",
        )
    return HelperError(text, "ble_error")


async def _status_without_bluez(result):
    """Adapter status on Windows and macOS, where the system's own Bluetooth stack is used (no BlueZ).

    A short scan is the check: it fails when there is no adapter or Bluetooth is switched off."""
    result["dbus_socket"] = None
    try:
        from bleak import BleakScanner
        await asyncio.wait_for(BleakScanner.discover(timeout=1.0), 15)
        result["available"] = True
    except Exception as exc:
        text = str(exc).lower()
        if "off" in text or "radio" in text or "disabled" in text:
            result.update(available=False, error="Bluetooth is switched off in Windows.", code="adapter_off")
        elif "no" in text and "adapter" in text:
            result.update(available=False, error="No Bluetooth adapter found on this computer.", code="no_adapter")
        else:
            result.update(available=False, error=f"Bluetooth is not available: {exc}", code="ble_error")
    return result


async def cmd_status(_args):
    result = {"dbus_socket": DBUS_SOCKET, "keep_alive": KEEP_ALIVE}
    try:
        import bleak  # noqa: F401
        from importlib.metadata import version
        result["bleak"] = version("bleak")
        result["aiobmsble"] = version("aiobmsble")
    except Exception as exc:  # pragma: no cover - image always has them
        result.update(available=False, error=f"Bluetooth libraries missing: {exc}", code="no_library")
        return result
    if sys.platform != "linux":
        return await _status_without_bluez(result)
    try:
        from dbus_fast import BusType, Message
        from dbus_fast.aio import MessageBus

        bus = await asyncio.wait_for(MessageBus(bus_type=BusType.SYSTEM).connect(), 5)
        try:
            reply = await asyncio.wait_for(bus.call(Message(
                destination="org.bluez", path="/", interface="org.freedesktop.DBus.ObjectManager",
                member="GetManagedObjects")), 5)
        finally:
            bus.disconnect()
        if reply.message_type.name == "ERROR":
            raise RuntimeError(f"{reply.error_name}: {reply.body}")
        adapters = []
        for path, ifaces in (reply.body[0] or {}).items():
            a = ifaces.get("org.bluez.Adapter1")
            if a is None:
                continue
            adapters.append({
                "path": path,
                "address": a.get("Address").value if a.get("Address") else None,
                "powered": bool(a.get("Powered").value) if a.get("Powered") else None,
            })
        result["adapters"] = adapters
        result["available"] = any(a.get("powered") for a in adapters)
        if not adapters:
            result.update(error="No Bluetooth adapter found on the host.", code="no_adapter")
        elif not result["available"]:
            result.update(error="Bluetooth adapter is powered off.", code="adapter_off")
    except Exception as exc:
        err = _map_error(exc)
        result.update(available=False, error=str(err), code=err.code)
    return result


async def _identify(device, adv):
    try:
        from aiobmsble.utils import bms_identify
        cls = await bms_identify(adv, device.address)
        return cls
    except Exception:
        log.debug("bms_identify failed for %s", device.address, exc_info=True)
        return None


async def cmd_scan(args):
    from bleak import BleakScanner

    timeout = min(max(float(args.get("timeout", 8)), 1.0), 30.0)
    want_all = bool(args.get("all"))
    found = {}

    def on_adv(device, adv):
        _remember(device, adv)
        found[device.address.upper()] = (device, adv)

    try:
        async with BleakScanner(on_adv):
            await asyncio.sleep(timeout)
    except Exception as exc:
        raise _map_error(exc) from exc

    devices = []
    for addr, (device, adv) in found.items():
        cls = await _identify(device, adv)
        name = adv.local_name or device.name
        devices.append({
            "address": addr,
            "name": name or f"Unknown ({addr[:8]})",
            "rssi": adv.rssi,
            "bms_type": cls.bms_id() if cls else None,
        })
    devices.sort(key=lambda d: (d["bms_type"] is None, -(d["rssi"] or -999)))
    if not want_all:
        bms_only = [d for d in devices if d["bms_type"]]
        # Nothing recognised: return everything so the user can still pick.
        devices = bms_only or devices
    return devices


async def _release_stale(address):
    """True when BlueZ held a connection to `address` that this process does not and it was dropped.

    A helper that is killed or crashes leaves its Bluetooth links open in BlueZ, and a connected
    device stops advertising, so every scan ends in "not found" until something disconnects it.
    A link this process holds (_gatt, _bms) is never touched. Any failure here is ignored: the
    caller reports the scan's own result."""
    if address in _gatt or address in _bms or sys.platform != "linux":
        return False
    try:
        from dbus_fast import BusType, Message
        from dbus_fast.aio import MessageBus

        bus = await asyncio.wait_for(MessageBus(bus_type=BusType.SYSTEM).connect(), 5)
        try:
            reply = await asyncio.wait_for(bus.call(Message(
                destination="org.bluez", path="/", interface="org.freedesktop.DBus.ObjectManager",
                member="GetManagedObjects")), 5)
            if reply.message_type.name == "ERROR":
                return False
            for path, ifaces in (reply.body[0] or {}).items():
                dev = ifaces.get("org.bluez.Device1")
                if dev is None or "Address" not in dev or "Connected" not in dev:
                    continue
                if str(dev["Address"].value).upper() != address or not dev["Connected"].value:
                    continue
                log.warning("BlueZ still holds a connection to %s that this helper does not: disconnecting it", address)
                off = await asyncio.wait_for(bus.call(Message(
                    destination="org.bluez", path=path, interface="org.bluez.Device1", member="Disconnect")), 10)
                return off.message_type.name != "ERROR"
        finally:
            bus.disconnect()
    except Exception:
        log.debug("could not check %s for a stale connection", address, exc_info=True)
    return False


async def _find(address, timeout):
    """Return (BLEDevice, AdvertisementData) for address, scanning if needed."""
    hit = _seen.get(address)
    if hit and time.monotonic() - hit[2] < SEEN_TTL:
        return hit[0], hit[1]
    from bleak import BleakScanner

    captured = {}

    def match(device, adv):
        if device.address.upper() == address:
            captured["adv"] = adv
            return True
        return False

    try:
        device = await BleakScanner.find_device_by_filter(match, timeout=timeout)
        if device is None and await _release_stale(address):
            # The link BlueZ held is gone, so the device advertises again: look once more, briefly.
            await asyncio.sleep(1)
            device = await BleakScanner.find_device_by_filter(match, timeout=min(timeout, 6.0))
    except Exception as exc:
        raise _map_error(exc) from exc
    if device is None:
        raise HelperError(f"Device {address} not found — is it powered and in range?", "not_found")
    _remember(device, captured["adv"])
    return device, captured["adv"]


async def _drop_bms(address, reset=False):
    bms = _bms.pop(address, None)
    if bms is not None:
        try:
            await bms.disconnect(reset=reset)
        except Exception:
            log.debug("disconnect failed for %s", address, exc_info=True)


async def cmd_read_bms(args):
    address = norm_address(args.get("address"))
    timeout = min(max(float(args.get("timeout", 20)), 5.0), 60.0)
    try:
        async with asyncio.timeout(timeout):
            bms = _bms.get(address)
            if bms is None or not _bms_connected(bms):
                await _make_room(address)
            if bms is None:
                device, adv = await _find(address, min(10.0, timeout / 2))
                # An explicit type (e.g. "jbd_bms", "jikong_bms") covers rebranded
                # packs whose name / MAC prefix aiobmsble does not recognise.
                forced = str(args.get("bms_type") or "").strip()
                cls = None
                if forced:
                    from aiobmsble.utils import bms_cls
                    if not forced.endswith("_bms") or not forced.replace("_", "").isalnum():
                        raise HelperError(f"unknown BMS type {forced!r}", "bad_request")
                    cls = await bms_cls(forced)
                    if cls is None:
                        raise HelperError(f"unknown BMS type {forced!r}", "bad_request")
                else:
                    cls = await _identify(device, adv)
                if cls is None:
                    raise HelperError(f"{address} is not a recognised Bluetooth BMS — choose its type in the BMS settings", "unsupported")
                from aiobmsble import BMSConfig
                bms = cls(device, BMSConfig(keep_alive=KEEP_ALIVE))
                _bms[address] = bms
                log.info("identified %s as %s", address, cls.bms_id())
            sample = await bms.async_update()
    except HelperError:
        await _drop_bms(address)
        raise
    except Exception as exc:
        # Reset so the next poll starts from a clean connection, with a fresh
        # scan: a cached scan result goes stale once BlueZ forgets the device.
        await _drop_bms(address, reset=True)
        _seen.pop(address, None)
        raise _map_error(exc) from exc
    data = flatten_sample(sample)
    if not data:
        raise HelperError("BMS returned no numeric values", "empty")
    data["__kind"] = type(bms).__module__.rsplit(".", 1)[-1]
    if data["__kind"] == "jikong_bms":
        extra = await _jk_extra(address, bms)
        if extra:
            data["__jk"] = extra
    return data


async def _jk_extra(address, bms):
    """The board's identity (asked for once per connection object) and all its alarm bits. Never fails the reading
    that was already taken. aiobmsble (pinned) keeps its last whole frame in _msg."""
    frame = bytes(getattr(bms, "_msg", b"") or b"")
    known = _jk_info.get(address)
    if known is None or known[0] is not bms:
        tries = known[2] if known is not None and known[3] is bms else 0
        info = None
        if tries < 3:  # a board that never answers must not slow every reading down
            try:
                async with asyncio.timeout(6):
                    await bms.device_info()
                msg = bytes(getattr(bms, "_msg", b"") or b"")
                if len(msg) >= JK_FRAME and msg[4] == 3:
                    info = jk_info(msg)
            except Exception:
                log.debug("no device info from %s", address, exc_info=True)
        known = _jk_info[address] = (bms if info else None, info, tries + 1, bms)
    if not known[1]:
        return None
    out = dict(known[1])
    bits = jk_alarm_bits(frame, out["software_version"])
    if bits is not None:
        out["alarm_bits"] = bits
    return out


class GattLink:
    """A kept-alive GATT connection with one notify characteristic."""

    def __init__(self, client, notify_uuid):
        self.client = client
        self.notify_uuid = notify_uuid
        self.buf = bytearray()
        self.event = asyncio.Event()

    def on_notify(self, _char, data):
        self.buf.extend(data)
        if len(self.buf) > 8192:
            del self.buf[:-8192]
        self.event.set()


def _bms_connected(bms):
    client = getattr(bms, "_client", None)
    return bool(client is not None and getattr(client, "is_connected", False))


async def _make_room(address):
    """Close links to other devices so that, with the one about to open,
    at most MAX_LINKS are open. Oldest first. A BMS keeps its object (and
    its identified type) and reconnects on its next read."""
    others = [("gatt", a) for a in _gatt if a != address]
    others += [("bms", a) for a, b in _bms.items() if a != address and _bms_connected(b)]
    cap = 1 if _single else MAX_LINKS
    while len(others) >= cap:
        kind, other = others.pop(0)
        if kind == "gatt":
            await _drop_gatt(other)
            continue
        try:
            await _bms[other].disconnect()
        except Exception:
            log.debug("bms disconnect failed for %s", other, exc_info=True)


async def _drop_gatt(address):
    link = _gatt.pop(address, None)
    if link is not None:
        try:
            await link.client.disconnect()
        except Exception:
            log.debug("gatt disconnect failed for %s", address, exc_info=True)


def _not_found(exc):
    low = f"{type(exc).__name__}: {exc}".lower()
    return "notfound" in low or "not found" in low or "disappeared" in low


def _note_connect(crowded, ok):
    """Count connects that fail while other links are open; after
    CROWDED_FAILURES in a row, keep one link at a time from then on."""
    global _single, _crowded
    if ok or not crowded:
        _crowded = 0 if ok else _crowded
        return
    _crowded += 1
    if _crowded >= CROWDED_FAILURES and not _single and MAX_LINKS > 1:
        _single = True
        log.warning("connecting with other Bluetooth links open keeps failing; keeping one link at a time from now on")


async def _establish(device, address):
    from bleak import BleakClient
    from bleak_retry_connector import establish_connection

    return await establish_connection(
        BleakClient, device, address,
        disconnected_callback=lambda _c: _gatt.pop(address, None),
    )


async def _gatt_link(address, notify_uuid, timeout):
    """Kept-alive connection. notify_uuid=None: plain reads, any open link will do."""
    link = _gatt.get(address)
    if link and link.client.is_connected and (notify_uuid is None or link.notify_uuid == notify_uuid):
        return link
    await _drop_gatt(address)
    await _make_room(address)
    crowded = any(a != address for a in _gatt)
    scan_timeout = min(10.0, timeout / 2)
    try:
        device, _adv = await _find(address, scan_timeout)
        try:
            client = await _establish(device, address)
        except Exception as exc:
            # The cached scan result goes stale once BlueZ forgets the device, and
            # every retry with it fails ("device disappeared"). Forget it, and when
            # that is the error, scan again straight away.
            _seen.pop(address, None)
            if not _not_found(exc):
                raise
            device, _adv = await _find(address, scan_timeout)
            client = await _establish(device, address)
    except Exception:
        _note_connect(crowded, ok=False)
        raise
    _note_connect(crowded, ok=True)
    link = GattLink(client, notify_uuid)
    if notify_uuid:
        await client.start_notify(notify_uuid, link.on_notify)
    _gatt[address] = link
    return link


async def lux_write(client, write_uuid, frame, mode, delay_ms):
    """One submission only: a timeout must never switch mode and replay a write."""
    mtu = getattr(client, "mtu_size", 23)
    info = {"writeMode": mode, "mtu": mtu}
    if mode == "long-response":
        await client.write_gatt_char(write_uuid, frame, response=True)
        return info
    char = client.services.get_characteristic(write_uuid)
    if char is None or "write-without-response" not in char.properties:
        raise HelperError("write without response is not advertised", "unsupported")
    size = min(max(20, mtu - 3), char.max_write_without_response_size)
    if not isinstance(size, int) or size < 1:
        raise HelperError("invalid negotiated write size", "bad_response")
    info.update(chunkSize=size, chunkDelayMs=delay_ms)
    for offset in range(0, len(frame), size):
        await client.write_gatt_char(char, frame[offset:offset + size], response=False)
        if offset + size < len(frame) and delay_ms:
            await asyncio.sleep(delay_ms / 1000)
    return info


async def _exchange(args, framing):
    """Write one request frame, return the matching notified response frame."""
    address = norm_address(args.get("address"))
    write_uuid = str(args.get("write_uuid") or "").strip().lower()
    notify_uuid = str(args.get("notify_uuid") or "").strip().lower()
    if not write_uuid or not notify_uuid:
        raise HelperError("write_uuid and notify_uuid are required", "bad_request")
    try:
        frame = bytes.fromhex(str(args.get("frame") or ""))
    except ValueError as exc:
        raise HelperError("frame must be hex", "bad_request") from exc
    if len(frame) < 4 or len(frame) > 256:
        raise HelperError("frame length out of range", "bad_request")
    if framing == "luxpower" and (len(frame) < 36 or frame[:2] != b"\xA1\x1A"):
        raise HelperError("not a Luxpower request frame", "bad_request")
    timeout = min(max(float(args.get("timeout", 15)), 2.0), 60.0)
    unit_id, fc = frame[0], frame[1]

    try:
        async with asyncio.timeout(timeout):
            link = await _gatt_link(address, notify_uuid, timeout)
            link.buf.clear()
            link.event.clear()
            diagnostics = {}
            if framing == "luxpower":
                mode = args.get("write_mode", "long-response")
                if mode not in ("long-response", "chunked-no-response"):
                    raise HelperError("invalid LuxPower write mode", "bad_request")
                delay = float(args.get("chunk_delay_ms", 300))
                if not math.isfinite(delay) or not 0 <= delay <= 1000:
                    raise HelperError("invalid chunk delay", "bad_request")
                diagnostics = await lux_write(link.client, write_uuid, frame, mode, delay)
            else:
                await link.client.write_gatt_char(write_uuid, frame, response=None)
            while True:
                await link.event.wait()
                link.event.clear()
                if framing == "luxpower":
                    resp = None
                    while True:
                        link.buf[:] = lux_sync(link.buf)
                        need = lux_frame_length(link.buf)
                        if need is None or len(link.buf) < need:
                            break
                        candidate = bytes(link.buf[:need])
                        del link.buf[:need]
                        if lux_matches(candidate, frame):
                            resp = candidate
                            break
                    if resp is not None:
                        break
                    continue
                synced = modbus_sync(link.buf, unit_id, fc)
                if len(synced) != len(link.buf):
                    link.buf[:] = synced
                need = modbus_frame_length(link.buf, unit_id, fc)
                if need is not None and len(link.buf) >= need:
                    resp = bytes(link.buf[:need])
                    del link.buf[:need]
                    break
    except HelperError:
        raise
    except Exception as exc:
        await _drop_gatt(address)
        raise _map_error(exc) from exc
    if not KEEP_ALIVE:
        await _drop_gatt(address)
    return {"frame": resp.hex(), "diagnostics": diagnostics}


async def cmd_modbus(args):
    return await _exchange(args, "modbus")


async def cmd_luxpower(args):
    return await _exchange(args, "luxpower")


def full_uuid(u):
    """'2a03' / '0x2a03' / full form -> lower-case 128-bit UUID string."""
    u = str(u or "").strip().lower()
    if u.startswith("0x"):
        u = u[2:]
    if len(u) == 4 and all(c in "0123456789abcdef" for c in u):
        return f"0000{u}-0000-1000-8000-00805f9b34fb"
    if len(u) == 36:
        return u
    raise HelperError(f"invalid UUID {u!r}", "bad_request")


async def cmd_phocos_gatt_change(args):
    """Validated 1810 settings RMW; no blind retry after write dispatch."""
    address = norm_address(args.get("address"))
    field=args.get("field")
    if args.get("characteristic") not in (None,"2a0c","2a0d","2a0e"):
        raise HelperError("unsupported Phocos setting characteristic","unsupported")
    timeout=min(max(float(args.get("timeout",20)),3.0),60.0); wrote=False
    try:
        async with asyncio.timeout(timeout):
            link=await _gatt_link(address,None,timeout); client=link.client
            svc=client.services.get_service(full_uuid("1810"))
            if svc is None: raise HelperError("Phocos service unavailable","unsupported")
            chars={}
            for u in ("2a02","2a04","2a05","2a0c","2a0d","2a0e"):
                chars[u]=svc.get_characteristic(full_uuid(u))
            for u in ("2a02","2a05"):
                if chars[u] is None: raise HelperError("identity/ratings characteristic unavailable","unsupported")
            identity=bytes(await client.read_gatt_char(chars["2a02"])); ratings=bytes(await client.read_gatt_char(chars["2a05"]))
            if len(identity)<20 or len(ratings)<16: raise HelperError("short identity/ratings payload","malformed")
            model=chr(identity[19]); nominal=int.from_bytes(ratings[14:16],"little")/10; watts=int.from_bytes(ratings[12:14],"little")
            ac_voltage=int.from_bytes(ratings[4:6],"little")/10
            try: spec=catalogue(model,nominal,watts,ac_voltage)
            except ValueError as exc: raise HelperError(str(exc),"unsupported") from exc
            if field not in spec: raise HelperError("unsupported Phocos setting","unsupported")
            meta=spec[field]; u=meta["characteristic"]
            if args.get("characteristic") not in (None,u): raise HelperError("field/characteristic mismatch","bad_request")
            ch=chars[u]
            if ch is None:
                if u=="2a0e": return {"ok":False,"status":"refused","reason":"optional characteristic absent"}
                raise HelperError("Phocos setting characteristic unavailable","unsupported")
            if "write" not in getattr(ch,"properties",[]): raise HelperError("write-with-response unsupported","unsupported")
            raw=bytearray(await client.read_gatt_char(ch))
            if (u!="2a0e" and len(raw)!=20) or (u=="2a0e" and len(raw)<2): raise HelperError("invalid Phocos settings payload length","malformed")
            off=meta.get("offset",0); width=meta["width"]
            def decode(buf):
                n=int.from_bytes(buf[off:off+width],"little")
                if "bit" in meta: return bool(n & (1<<meta["bit"]))
                if meta["type"]=="bool": return bool(n & 1)
                return n/meta.get("scale",1)
            current=decode(raw)
            value=args.get("value"); expected=args.get("expected")
            requested=value
            def valid_number(candidate):
                if isinstance(candidate,bool) or not isinstance(candidate,(int,float)) or not math.isfinite(candidate): return False
                if "allowed" in meta and candidate not in meta["allowed"]: return False
                if "min" in meta and not meta["min"]<=candidate<=meta["max"]: return False
                scale=meta.get("scale",1); packed=candidate*scale
                return float(packed).is_integer()
            if meta["type"] in ("bool",):
                if type(value) is not bool or type(expected) is not bool or type(current) is not bool: raise HelperError("boolean value and expected required","bad_request")
            else:
                if not valid_number(value) or not valid_number(expected) or not valid_number(current): raise HelperError("current/expected/value outside catalogue type, step, or range","bad_request")
                scale=meta.get("scale",1); packed=value*scale
                value=int(packed)
            if current!=expected: return {"ok":False,"status":"refused","reason":"stale expected value","current":current}
            if u=="2a0c":
                other=bytearray(await client.read_gatt_char(chars[u]))
                if len(other)!=20: raise HelperError("invalid 2a0c payload length","malformed")
                if field=="float_voltage" and value/meta.get("scale",1)>int.from_bytes(other[8:10],"little")/10: raise HelperError("float voltage exceeds boost voltage","bad_request")
                if field=="boost_voltage" and value/meta.get("scale",1)<int.from_bytes(other[6:8],"little")/10: raise HelperError("boost voltage below float voltage","bad_request")
                if field=="max_utility_charging_current" and value>other[4]: raise HelperError("utility current exceeds total charging current","bad_request")
                if field=="max_charging_current" and other[5]>value: raise HelperError("utility current exceeds total charging current","bad_request")
            if current==requested: return {"ok":True,"status":"verified","value":current}
            if field == "output_voltage":
                # APK setting 10 requires AC output off. Re-read the mode in this
                # transaction; a prior UI/poll sample cannot authorize this write.
                status_char = chars["2a04"]
                if status_char is None:
                    return {"ok":False,"status":"refused","reason":"Standby mode cannot be verified"}
                status = bytes(await client.read_gatt_char(status_char))
                if len(status) < 13 or status[12] != ord("S"):
                    return {"ok":False,"status":"refused","reason":"AC output voltage can only change in standby (AC output off)"}
            if "bit" in meta:
                word=int.from_bytes(raw[off:off+width],"little"); mask=1<<meta["bit"]; word=(word|mask) if value else (word&~mask); raw[off:off+width]=word.to_bytes(width,"little")
            else: raw[off:off+width]=int(value).to_bytes(width,"little")
            try:
                wrote=True; await client.write_gatt_char(ch,bytes(raw),response=True)
            except Exception as exc: return {"ok":False,"status":"sent_unverified","reason":str(_map_error(exc))}
            try: check=bytes(await client.read_gatt_char(ch))
            except Exception as exc: return {"ok":False,"status":"sent_unverified","reason":str(_map_error(exc))}
            if len(check)!=len(raw): return {"ok":False,"status":"sent_unverified","reason":"malformed readback"}
            got=decode(check); return {"ok":got==requested,"status":"done" if got==requested else "mismatch","readback":got}
    except HelperError:
        if not KEEP_ALIVE: await _drop_gatt(address)
        raise
    except Exception as exc:
        if not KEEP_ALIVE: await _drop_gatt(address)
        if wrote: return {"ok":False,"status":"sent_unverified","reason":str(_map_error(exc))}
        raise _map_error(exc) from exc


async def cmd_gatt_read(args):
    """Read characteristics by (service, characteristic). Never writes.
    The service is part of the key because some devices reuse standard
    characteristic UUIDs in several services."""
    address = norm_address(args.get("address"))
    reads = args.get("reads") or []
    if not isinstance(reads, list) or not reads or len(reads) > 32:
        raise HelperError("reads must be a list of 1-32 {service, characteristic}", "bad_request")
    wanted = [(full_uuid(r.get("service")), full_uuid(r.get("characteristic"))) for r in reads]
    timeout = min(max(float(args.get("timeout", 20)), 3.0), 60.0)
    values = []
    diagnostics = []
    try:
        async with asyncio.timeout(timeout):
            link = await _gatt_link(address, None, timeout)
            client = link.client
            for index, (svc_uuid, char_uuid) in enumerate(wanted):
                svc = client.services.get_service(svc_uuid)
                ch = svc.get_characteristic(char_uuid) if svc else None
                detail = {"service": svc_uuid, "characteristic": char_uuid,
                          "serviceUuid": getattr(svc, "uuid", None),
                          "characteristicUuid": getattr(ch, "uuid", None),
                          "handle": getattr(ch, "handle", None),
                          "properties": list(getattr(ch, "properties", [])),
                          "sampledAt": time.time()}
                diagnostics.append(detail)
                if ch is None:
                    values.append(None)
                    detail["status"] = "absent"
                    continue
                try:
                    raw = bytes(await client.read_gatt_char(ch))
                    values.append(raw.hex())
                    detail.update({"status": "read", "length": len(raw)})
                except Exception as exc:
                    detail.update({"status": "error", "error": str(_map_error(exc))})
                    # Optional metadata failure must not discard good telemetry.
                    if reads[index].get("optional") is not True:
                        raise
                    values.append(None)
    except HelperError:
        raise
    except Exception as exc:
        await _drop_gatt(address)
        raise _map_error(exc) from exc
    if all(v is None for v in values):
        raise HelperError("none of the requested characteristics exist on this device", "unsupported")
    if not KEEP_ALIVE:
        await _drop_gatt(address)
    return {"values": values, "diagnostics": diagnostics}


async def _bms_kind(address, forced, timeout):
    """'jbd' / 'jk' for a pack: its set type, else the type polling identified."""
    forced = str(forced or "").strip()
    module = forced
    if not module:
        bms = _bms.get(address)
        if bms is not None:
            module = type(bms).__module__.rsplit(".", 1)[-1]
        else:
            device, adv = await _find(address, min(10.0, timeout / 2))
            cls = await _identify(device, adv)
            module = cls.__module__.rsplit(".", 1)[-1] if cls else ""
    kind = BMS_KINDS.get(module)
    if kind is None:
        raise HelperError(f"Switching charging or discharging is available for JBD and JK packs only (this one is {module or 'unknown'})", "unsupported")
    return kind


async def cmd_bms_switch(args):
    """Turn charging or discharging on/off on a JBD or JK pack. The pack's
    aiobmsble connection is dropped first (one link per device); the next poll
    reconnects and shows the new state, which the caller checks."""
    address = norm_address(args.get("address"))
    which = args.get("switch")
    if which not in ("charge", "discharge"):
        raise HelperError("switch must be charge or discharge", "bad_request")
    if not isinstance(args.get("on"), bool):
        raise HelperError("on must be true or false", "bad_request")
    on = args["on"]
    timeout = min(max(float(args.get("timeout", 25)), 5.0), 60.0)
    try:
        async with asyncio.timeout(timeout):
            kind = await _bms_kind(address, args.get("bms_type"), timeout)
            await _drop_bms(address)
            if kind == "jbd":
                charge_on = on if which == "charge" else args.get("charge_on")
                discharge_on = on if which == "discharge" else args.get("discharge_on")
                if not isinstance(charge_on, bool) or not isinstance(discharge_on, bool):
                    raise HelperError("the other switch's current state is required", "bad_request")
                # MOS control 0xE1: bit 0 set = charging off, bit 1 set = discharging off.
                mask = (0 if charge_on else 1) | (0 if discharge_on else 2)
                link = await _gatt_link(address, full_uuid("ff01"), timeout)
                link.buf.clear()
                link.event.clear()
                await link.client.write_gatt_char(full_uuid("ff02"), jbd_write_frame(0xE1, bytes([0, mask])), response=None)
                status = None
                while status is None:
                    await link.event.wait()
                    link.event.clear()
                    # Everything already received, frame by frame.
                    while (got := jbd_reply(link.buf, 0xE1)) is not None:
                        code, end = got
                        del link.buf[:end]
                        if code != -1:  # -1: damaged frame, look at the next one
                            status = code
                            break
                if status != 0:
                    raise HelperError("The BMS refused the change", "refused")
            else:
                link = await _gatt_link(address, full_uuid("ffe1"), timeout)
                # Ask for device info first (the JK app does too); then write the switch.
                await link.client.write_gatt_char(full_uuid("ffe1"), jk_command_frame(0x97), response=None)
                await asyncio.sleep(JK_SETTLE_S)
                value = (1 if on else 0).to_bytes(4, "little")
                await link.client.write_gatt_char(full_uuid("ffe1"), jk_command_frame(JK_SWITCH_REGISTER[which], value), response=None)
                await asyncio.sleep(JK_SETTLE_S)
    except HelperError:
        await _drop_gatt(address)
        raise
    except Exception as exc:
        await _drop_gatt(address)
        raise _map_error(exc) from exc
    await _drop_gatt(address)
    return {"kind": kind}


async def _jk_send(link, command, value=b""):
    link.buf.clear()
    link.event.clear()
    await link.client.write_gatt_char(full_uuid("ffe1"), jk_command_frame(command, value), response=None)


async def _jk_wait(link, pick, seconds):
    """What pick finds in the bytes received, or None when it has not come in time."""
    try:
        async with asyncio.timeout(seconds):
            while (got := pick(link.buf)) is None:
                await link.event.wait()
                link.event.clear()
            return got
    except TimeoutError:
        return None


async def _jk_ask(link, command, kind):
    """Ask for a frame. The board drops a request that comes while it is still sending, so it is asked again."""
    for _ in range(3):
        await _jk_send(link, command)
        frame = await _jk_wait(link, lambda buf: jk_frame(buf, kind), JK_ASK_S)
        if frame is not None:
            await asyncio.sleep(JK_GAP_S)
            return frame
    raise HelperError("The BMS did not answer. Close the JK app if it is connected, and try again.", "timeout")


async def cmd_jk_settings(args):
    """A JK pack's settings, as the bytes of its settings frame and the named parts of its device info. With write,
    one setting is changed first, over the same connection, and only on the board the caller looked at. An error with
    the code "not_sent" means nothing was written; any other leaves that open once a change was asked for."""
    address = norm_address(args.get("address"))
    timeout = min(max(float(args.get("timeout", 30)), 5.0), 60.0)
    write = args.get("write")
    if write is not None:
        command, length, value = (write.get(k) for k in ("command", "length", "value")) if isinstance(write, dict) else (None,) * 3
        whole = all(isinstance(v, int) and not isinstance(v, bool) for v in (command, length, value))
        # 0x01-0x3B are the settings; above are calibration, presets, emergency, resets and passwords. 0xB3, 0xB4: times.
        if not whole or not (1 <= command <= 0x3B or command in (0xB3, 0xB4)) or length not in (1, 4) or not 0 <= value < 1 << (8 * length):
            raise HelperError("not a setting that can be changed", "not_sent")
    sent = False
    try:
        async with asyncio.timeout(timeout):
            await _drop_bms(address)  # one link per pack; the next poll reconnects
            link = await _gatt_link(address, full_uuid("ffe1"), timeout)
            info = jk_info(await _jk_ask(link, 0x97, 3))
            if write is not None:
                if info["model"] != write.get("model") or info["software_version"] != write.get("software"):
                    raise HelperError("The board is not the one that was read before. Read it again.", "not_sent")
                sent = True
                await _jk_send(link, command, value.to_bytes(length, "little"))
                if await _jk_wait(link, jk_ack, JK_ACK_S) == 0:
                    raise HelperError("The BMS refused the change", "refused")
                await asyncio.sleep(JK_STORE_S)
                if command in (0xB3, 0xB4):
                    info = jk_info(await _jk_ask(link, 0x97, 3))
            settings = await _jk_ask(link, 0x96, 1)
    except Exception as exc:
        await _drop_gatt(address)
        err = exc if isinstance(exc, HelperError) else _map_error(exc)
        if write is not None and not sent and err.code != "not_sent":
            err = HelperError(str(err), "not_sent")
        raise err from exc
    await _drop_gatt(address)
    return {**info, "settings": settings[6:299].hex()}


async def cmd_disconnect(args):
    address = norm_address(args.get("address"))
    await _drop_bms(address)
    await _drop_gatt(address)
    return True


async def cmd_set_log_level(args):
    """Settings → Logs: the app's level, so Debug there includes this helper."""
    level = str(args.get("level") or "").upper()
    if level not in ("DEBUG", "INFO", "WARNING", "ERROR"):
        raise HelperError(f"unknown log level {level!r}", "bad_request")
    logging.getLogger().setLevel(level)
    return {"level": level}


async def cmd_set_max_links(args):
    """Bluetooth devices added or removed in Settings: links kept open at once.
    Extra links close when their device's turn comes (_make_room)."""
    global MAX_LINKS
    try:
        n = int(args.get("links"))
    except (TypeError, ValueError):
        raise HelperError("links must be a number", "bad_request")
    MAX_LINKS = max(1, min(n, 7))
    return {"links": MAX_LINKS, "single": _single}


async def cmd_disconnect_all(_args):
    for address in list(_bms):
        await _drop_bms(address)
    for address in list(_gatt):
        await _drop_gatt(address)
    return True


COMMANDS = {
    "status": cmd_status,
    "scan": cmd_scan,
    "read_bms": cmd_read_bms,
    "modbus": cmd_modbus,
    "luxpower": cmd_luxpower,
    "gatt_read": cmd_gatt_read,
    "phocos_gatt_change": cmd_phocos_gatt_change,
    "bms_switch": cmd_bms_switch,
    "jk_settings": cmd_jk_settings,
    "disconnect": cmd_disconnect,
    "disconnect_all": cmd_disconnect_all,
    "set_log_level": cmd_set_log_level,
    "set_max_links": cmd_set_max_links,
}


def _emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


async def _handle(line):
    try:
        req = json.loads(line)
    except ValueError:
        _emit({"id": None, "ok": False, "error": "invalid JSON", "code": "bad_request"})
        return
    rid = req.get("id")
    fn = COMMANDS.get(req.get("cmd"))
    if fn is None:
        _emit({"id": rid, "ok": False, "error": f"unknown command {req.get('cmd')!r}", "code": "bad_request"})
        return
    try:
        result = await fn(req.get("args") or {})
        _emit({"id": rid, "ok": True, "result": result})
    except HelperError as exc:
        _emit({"id": rid, "ok": False, "error": str(exc), "code": exc.code})
    except Exception as exc:
        log.exception("command %s failed", req.get("cmd"))
        err = _map_error(exc)
        _emit({"id": rid, "ok": False, "error": str(err), "code": err.code})


async def _stdin_reader(loop):
    """Return an async readline() for stdin.

    Unix reads the pipe on the event loop. Windows cannot register stdin with its event loop, so a
    worker thread reads each line and hands it over (it ends with the process)."""
    if sys.platform != "win32":
        reader = asyncio.StreamReader(limit=1024 * 1024)
        await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
        return reader.readline
    import threading
    lines = asyncio.Queue()

    def pump():
        try:
            for raw in sys.stdin.buffer:
                loop.call_soon_threadsafe(lines.put_nowait, raw)
        finally:
            loop.call_soon_threadsafe(lines.put_nowait, b"")

    threading.Thread(target=pump, daemon=True).start()
    return lines.get


async def main():
    loop = asyncio.get_running_loop()
    readline = await _stdin_reader(loop)
    _emit({"event": "ready", "pid": os.getpid(), "keep_alive": KEEP_ALIVE})
    try:
        while True:
            line = await readline()
            if not line:
                break  # parent closed stdin
            line = line.strip()
            if line:
                await _handle(line)  # strictly one command at a time
    finally:
        await cmd_disconnect_all({})


def _self_test():
    assert norm_address("aa:bb:cc:dd:ee:ff") == "AA:BB:CC:DD:EE:FF"
    for bad in ("", "aa:bb", "zz:bb:cc:dd:ee:ff", None):
        try:
            norm_address(bad)
        except HelperError:
            pass
        else:
            raise AssertionError(f"accepted {bad!r}")
    flat = flatten_sample({
        "voltage": 52.1, "current": -3.2, "battery_level": 87, "battery_charging": False,
        "cell_voltages": [3.3, 3.31], "temp_values": [21.5], "problem": True,
        "packs": [{"voltage": 26.0, "cell_voltages": [3.2]}], "name": "x", "nan": float("nan"),
    })
    assert flat == {
        "voltage": 52.1, "current": -3.2, "battery_level": 87, "battery_charging": 0,
        "cell_voltage_1": 3.3, "cell_voltage_2": 3.31, "temp_1": 21.5, "problem": 1,
        "pack_1_voltage": 26.0, "pack_1_cell_voltage_1": 3.2,
    }, flat
    # read response: 01 03 04 <4 data bytes> crc crc
    assert modbus_frame_length(bytearray(b"\x01\x03"), 1, 3) is None
    assert modbus_frame_length(bytearray(b"\x01\x03\x04"), 1, 3) == 9
    assert modbus_frame_length(bytearray(b"\x01\x83\x02"), 1, 3) == 5
    assert modbus_frame_length(bytearray(b"\x01\x06"), 1, 6) == 8
    assert modbus_sync(bytearray(b"\x00\x99\x01\x03\x02"), 1, 3) == bytearray(b"\x01\x03\x02")
    assert modbus_sync(bytearray(b"\x00\x99\x01"), 1, 3) == bytearray(b"\x01")
    assert modbus_sync(bytearray(b"\x00\x99"), 1, 3) == bytearray()
    req = bytes.fromhex("a11a0500200001c244543632303030353735120000043632303033553232373100002800b019")
    resp = bytes.fromhex("a11a05006f0001c20000000000000000000061000104363230303355323237310000" "50" + "00" * 80 + "0000")
    assert lux_frame_length(bytearray(resp)) == len(resp) and lux_matches(resp, req)
    push = resp[:21] + b"\x03" + resp[22:]
    assert not lux_matches(push, req)
    assert lux_sync(bytearray(b"\x00\x01" + resp[:10])) == bytearray(resp[:10])
    assert lux_sync(bytearray(b"\x00\xa1")) == bytearray(b"\xa1")
    assert lux_sync(bytearray(b"\xa1\x1a\x05\x00\xff\xff" + resp)) == bytearray(resp)
    # JBD MOS control, all on: the well-known DD 5A E1 02 00 00 FF 1D 77
    assert jbd_write_frame(0xE1, b"\x00\x00").hex() == "dd5ae1020000ff1d77"
    assert jbd_write_frame(0xE1, b"\x00\x02").hex() == "dd5ae1020002ff1b77"
    assert jbd_reply(bytearray.fromhex("00dde10000ffff77"), 0xE1) == (0, 8)
    assert jbd_reply(bytearray.fromhex("dde10000ffff00"), 0xE1) == (-1, 7)  # bad tail
    assert jbd_reply(bytearray.fromhex("dde18000ff8077"), 0xE1) == (0x80, 7)
    assert jbd_reply(bytearray.fromhex("dde100"), 0xE1) is None
    # JK device-info request: AA 55 90 EB 97 00 ... 11
    assert jk_command_frame(0x97).hex() == "aa5590eb97" + "00" * 14 + "11"
    f = jk_command_frame(0x1D, (1).to_bytes(4, "little"))
    assert len(f) == 20 and f[4] == 0x1D and f[5] == 4 and f[6:10] == b"\x01\x00\x00\x00" and f[-1] == sum(f[:-1]) & 0xFF
    _self_test_bms_switch()
    _self_test_jk_settings()
    _self_test_gatt_link()
    assert full_uuid("2A03") == "00002a03-0000-1000-8000-00805f9b34fb"
    assert full_uuid("0x1810") == "00001810-0000-1000-8000-00805f9b34fb"
    print("ok")


def _self_test_bms_switch():
    """cmd_bms_switch against a fake GATT link: the frames it writes, and how
    it treats the JBD reply (accepted, refused, damaged then accepted)."""
    g = globals()
    saved = {k: g[k] for k in ("_gatt_link", "_drop_gatt", "_drop_bms", "_bms_kind", "JK_SETTLE_S")}
    g["JK_SETTLE_S"] = 0

    class Client:
        def __init__(self, link, replies):
            self.link, self.replies, self.writes = link, list(replies), []

        async def write_gatt_char(self, uuid, data, response=None):
            self.writes.append((uuid, bytes(data).hex()))
            if self.replies:
                self.link.on_notify(None, bytes.fromhex(self.replies.pop(0)))

    def run(kind, args, replies=()):
        link = GattLink(None, "notify")
        link.client = Client(link, replies)
        dropped = []

        async def fake_link(_a, _n, _t):
            return link

        async def fake_drop(address, reset=False):
            dropped.append(address)

        async def fake_kind(_a, _f, _t):
            return kind

        g.update(_gatt_link=fake_link, _drop_gatt=fake_drop, _drop_bms=fake_drop, _bms_kind=fake_kind, JK_SETTLE_S=0)
        try:
            result = asyncio.run(cmd_bms_switch({"address": "aa:bb:cc:00:00:01", "timeout": 5, **args}))
            return result, link.client.writes, dropped, None
        except HelperError as exc:
            return None, link.client.writes, dropped, exc
        finally:
            g.update(saved)

    ff02, ffe1 = full_uuid("ff02"), full_uuid("ffe1")
    # JBD: charging off, discharging stays on -> mask 0x01; reply accepted
    res, writes, dropped, err = run("jbd", {"switch": "charge", "on": False, "charge_on": True, "discharge_on": True}, ["dde10000ffff77"])
    assert err is None and res == {"kind": "jbd"}, err
    assert writes == [(ff02, jbd_write_frame(0xE1, b"\x00\x01").hex())], writes
    assert "AA:BB:CC:00:00:01" in dropped  # the aiobmsble link is released first
    # JBD: discharging off while charging is already off -> mask 0x03
    _, writes, _, err = run("jbd", {"switch": "discharge", "on": False, "charge_on": False, "discharge_on": True}, ["dde10000ffff77"])
    assert err is None and writes[0][1] == jbd_write_frame(0xE1, b"\x00\x03").hex()
    # JBD refuses (status 0x80)
    _, _, _, err = run("jbd", {"switch": "charge", "on": True, "charge_on": False, "discharge_on": True}, ["dde18000ff8077"])
    assert err is not None and err.code == "refused"
    # damaged frame first, then the real reply
    _, _, _, err = run("jbd", {"switch": "charge", "on": True, "charge_on": False, "discharge_on": True}, ["dde10000ffff00dde10000ffff77"])
    assert err is None, err
    # JBD without the other switch's state: refused before anything is written
    _, writes, _, err = run("jbd", {"switch": "charge", "on": True}, [])
    assert err is not None and err.code == "bad_request" and writes == []
    # JK: device info first, then register 0x1E (discharging) = 0
    res, writes, _, err = run("jk", {"switch": "discharge", "on": False}, [])
    assert err is None and res == {"kind": "jk"}
    assert writes == [(ffe1, jk_command_frame(0x97).hex()), (ffe1, jk_command_frame(0x1E, bytes(4)).hex())], writes
    _, writes, _, _ = run("jk", {"switch": "charge", "on": True}, [])
    assert writes[1][1] == jk_command_frame(0x1D, b"\x01\x00\x00\x00").hex()
    # bad requests
    for bad in ({"switch": "balance", "on": True}, {"switch": "charge", "on": "yes"}, {"switch": "charge"}):
        _, writes, _, err = run("jk", bad, [])
        assert err is not None and err.code == "bad_request" and writes == [], bad



def _self_test_jk_settings():
    """cmd_jk_settings and the extra JK readings against a fake board that answers the way the real ones do."""
    g = globals()
    names = ("_gatt_link", "_drop_gatt", "_drop_bms", "JK_ACK_S", "JK_STORE_S", "JK_ASK_S", "JK_GAP_S")
    saved = {k: g[k] for k in names}
    ffe1 = full_uuid("ffe1")

    def frame(kind, fields):
        raw = bytearray(JK_FRAME)
        raw[:5] = JK_HEAD + bytes([kind])
        for at, data in fields.items():
            raw[at:at + len(data)] = data
        raw[-1] = sum(raw[:-1]) & 0xFF
        return bytes(raw)

    info = {6: b"JK_PB2A16S20P", 22: b"19A", 30: b"19.05", 42: b"\x0c", 62: b"secret-pass", 118: b"123456", 150: b"\xfe\xff"}

    class Board:
        """Sends each frame in pieces with AT lines between them, and ignores the first `deaf` requests."""
        def __init__(self, link, deaf=0, ack=1, silent=False, fields=None):
            self.link, self.deaf, self.ack, self.silent, self.writes = link, deaf, ack, silent, []
            self.info, self.settings = {**info, **(fields or {})}, {18: (3600).to_bytes(4, "little")}

        def send(self, data):
            for i in range(0, len(data), 128):
                self.link.on_notify(None, data[i:i + 128])
                self.link.on_notify(None, b"AT\r\n")

        async def write_gatt_char(self, uuid, data, response=None):
            assert uuid == ffe1
            cmd = data[4]
            self.writes.append(cmd)
            if self.silent:
                return
            if self.deaf:
                self.deaf -= 1
                return
            if cmd == 0x97:
                self.send(frame(3, self.info))
            elif cmd == 0x96:
                self.send(frame(2, {}) + frame(1, self.settings) + frame(2, {}))
            else:
                if self.ack == 1 and cmd in (0xB3, 0xB4):
                    self.info[266 + cmd - 0xB3] = data[6:7]
                elif self.ack == 1:
                    self.settings[6 + (cmd - 1) * 4] = bytes(data[6:10])
                ack = JK_ACK + bytes([self.ack]) + bytes(12)
                self.link.on_notify(None, ack + bytes([sum(ack) & 0xFF]))

    def run(args, **board):
        link = GattLink(None, "notify")
        link.client = Board(link, **board)

        async def fake_link(_a, _n, _t):
            return link

        async def fake_drop(_address, reset=False):
            pass

        g.update(_gatt_link=fake_link, _drop_gatt=fake_drop, _drop_bms=fake_drop, JK_ACK_S=0.05, JK_STORE_S=0, JK_ASK_S=0.05, JK_GAP_S=0)
        try:
            return asyncio.run(cmd_jk_settings({"address": "aa:bb:cc:00:00:01", **args})), link.client, None
        except HelperError as exc:
            return None, link.client, exc
        finally:
            g.update(saved)

    res, board, err = run({}, deaf=1)
    assert err is None and board.writes == [0x97, 0x97, 0x96], err  # asked again when it did not answer
    assert res["model"] == "JK_PB2A16S20P" and res["software_version"] == "19.05" and res["power_on_count"] == 12
    assert bytes.fromhex(res["settings"])[12:16] == (3600).to_bytes(4, "little")
    assert "secret" not in json.dumps(res) and b"secret".hex() not in json.dumps(res) and b"123456".hex() not in json.dumps(res)
    change = {"command": 4, "length": 4, "value": 3650, "model": "JK_PB2A16S20P", "software": "19.05"}
    res, board, err = run({"write": change})
    assert err is None and board.writes == [0x97, 4, 0x96] and bytes.fromhex(res["settings"])[12:16] == (3650).to_bytes(4, "little")
    res, board, err = run({"write": {**change, "command": 0xB4, "length": 1, "value": 25}})
    assert err is None and board.writes == [0x97, 0xB4, 0x97, 0x96] and res["times"] == "0019", (err, res)
    _, board, err = run({"write": change}, ack=0)
    assert err.code == "refused" and board.writes == [0x97, 4]
    _, board, err = run({"write": change}, fields={30: b"10.07"})  # another board at this address
    assert err.code == "not_sent" and board.writes == [0x97]
    _, board, err = run({"write": change}, silent=True)
    assert err.code == "not_sent" and 4 not in board.writes
    for bad in ({"command": 0x6B}, {"command": 0x64}, {"command": 0xA3}, {"length": 2}, {"value": -1}, {"value": 1 << 32}, {"value": True}, {"length": 1}):
        _, board, err = run({"write": {**change, **bad}})
        assert err.code == "not_sent" and board.writes == [], bad
    broken = bytearray(frame(1, {}))
    broken[50] ^= 1
    assert jk_frame(broken, 1) is None and jk_frame(broken + frame(1, {}), 1) is not None and jk_frame(frame(1, {})[:200], 1) is None

    # Alarm bits: all 32 on new boards; on old ones 16, two bytes further on.
    live = frame(2, {166: b"\x10\x00\x01\x00", 136: b"\x08\x00"})
    assert jk_alarm_bits(live, "19.05") == 0x10010 and jk_alarm_bits(live, "10.07") == 8 and jk_alarm_bits(live, "") is None

    class Bms:
        def __init__(self, ok=True):
            self.ok, self.asked, self._msg = ok, 0, live

        async def device_info(self):
            self.asked += 1
            if not self.ok:
                raise TimeoutError
            self._msg = frame(3, info)

    async def twice(bms, n=2):
        got = []
        for _ in range(n):
            bms._msg = live
            got.append(await _jk_extra("AA:00:00:00:00:07", bms))
        return got

    good, bad = Bms(), Bms(ok=False)
    first, second = asyncio.run(twice(good))
    assert first == second and first["alarm_bits"] == 0x10010 and first["model"] == "JK_PB2A16S20P" and good.asked == 1
    assert asyncio.run(twice(bad, 5)) == [None] * 5 and bad.asked == 3
    _jk_info.clear()


def _self_test_gatt_link():
    """_gatt_link: a stale scan result is dropped and rescanned; only
    MAX_LINKS links (inverter or BMS) stay open, and only one once connects
    with others open keep failing."""
    g = globals()
    saved = {k: g[k] for k in ("_find", "_establish", "MAX_LINKS")}
    finds, closed = [], []

    class Client:
        is_connected = True

        def __init__(self, name):
            self.name = name

        async def disconnect(self):
            closed.append(self.name)

    async def fake_find(address, _t):
        finds.append(address)
        return "dev", None

    attempts = {"n": 0}

    async def flaky(_device, address):
        attempts["n"] += 1
        if attempts["n"] == 1:
            raise RuntimeError(f"BleakNotFoundError: {address}: device disappeared")
        return Client(address)

    try:
        g.update(_find=fake_find, _establish=flaky, MAX_LINKS=1)
        _gatt.clear()
        _gatt["AA:00:00:00:00:01"] = GattLink(Client("AA:00:00:00:00:01"), None)
        _seen["AA:00:00:00:00:02"] = ("stale", None, time.monotonic())
        link = asyncio.run(_gatt_link("AA:00:00:00:00:02", None, 20))
        assert link.client.name == "AA:00:00:00:00:02"
        assert finds == ["AA:00:00:00:00:02", "AA:00:00:00:00:02"], finds  # rescanned once
        assert "AA:00:00:00:00:02" not in _seen
        assert closed == ["AA:00:00:00:00:01"] and list(_gatt) == ["AA:00:00:00:00:02"], (closed, list(_gatt))

        async def refused(_device, _address):
            raise RuntimeError("BleakError: failed to discover services, device disconnected")

        finds.clear()
        g["_establish"] = refused
        _seen["AA:00:00:00:00:03"] = ("cached", None, time.monotonic())
        try:
            asyncio.run(_gatt_link("AA:00:00:00:00:03", None, 20))
            raise AssertionError("expected a failure")
        except RuntimeError:
            pass
        assert finds == ["AA:00:00:00:00:03"] and "AA:00:00:00:00:03" not in _seen  # no rescan, cache dropped
        assert _map_error(RuntimeError("BleakGATTProtocolError: (14, 'GATT Protocol Error: Unlikely Error')")).code == "gatt_error"
        # The D-Bus socket closed under the helper (seen after hours of running): every connect fails at once.
        for lost in (RuntimeError("BleakConnectionError: 58:2B:0A:50:89:D7 - 58:2B:0A:50:89:D7: Failed to connect after 9 attempt(s): EOFError"),
                     OSError(9, "Bad file descriptor"), BrokenPipeError(32, "Broken pipe")):
            assert _map_error(lost).code == "dbus_lost", lost
        assert _map_error(TimeoutError()).code == "timeout"
        assert _map_error(RuntimeError("BleakDeviceNotFoundError: not found")).code == "ble_error", "a device that is out of range is not a lost bus"

        # A device a killed helper left connected in BlueZ does not advertise, so the scan misses it:
        # the stale link is dropped and the scan repeated once. A link this process holds is left alone.
        import types
        scans, released = [], []

        class FakeScanner:
            hit = None

            @staticmethod
            async def find_device_by_filter(match, timeout=None):
                scans.append(timeout)
                if FakeScanner.hit is None or len(scans) < 2:
                    return None
                match(types.SimpleNamespace(address="AA:00:00:00:00:09"), "adv")
                return types.SimpleNamespace(address="AA:00:00:00:00:09")

        saved_mod = sys.modules.get("bleak")
        saved_rel = g["_release_stale"]
        sys.modules["bleak"] = types.SimpleNamespace(BleakScanner=FakeScanner)
        try:
            async def stale_dropped(address):
                released.append(address)
                return True

            async def nothing_stale(address):
                released.append(address)
                return False

            FakeScanner.hit = True
            g["_release_stale"] = stale_dropped
            device = asyncio.run(saved["_find"]("AA:00:00:00:00:09", 10.0))
            assert device[0].address == "AA:00:00:00:00:09" and len(scans) == 2 and scans[1] <= 6.0, scans
            assert released == ["AA:00:00:00:00:09"], released
            _seen.clear()
            scans.clear(), released.clear()
            g["_release_stale"] = nothing_stale
            try:
                asyncio.run(saved["_find"]("AA:00:00:00:00:09", 10.0))
                raise AssertionError("expected not_found")
            except HelperError as exc:
                assert exc.code == "not_found" and len(scans) == 1, (exc.code, scans)
            # held by this process: never released
            g["_release_stale"] = saved_rel
            _gatt["AA:00:00:00:00:09"] = object()
            assert asyncio.run(_release_stale("AA:00:00:00:00:09")) is False
            _gatt.clear()
        finally:
            g["_release_stale"] = saved_rel
            if saved_mod is None:
                sys.modules.pop("bleak", None)
            else:
                sys.modules["bleak"] = saved_mod
            _seen.clear()
            _gatt.clear()

        # A connected BMS counts too: it is disconnected (object kept) to make room.
        class Bms:
            def __init__(self):
                self._client = Client("bms")

            async def disconnect(self, reset=False):
                self._client.is_connected = False
                closed.append("bms")

        g["_establish"] = lambda _d, a: _ok(a)

        async def _ok(a):
            return Client(a)

        _gatt.clear()
        closed.clear()
        _bms["BB:00:00:00:00:01"] = Bms()
        asyncio.run(_gatt_link("AA:00:00:00:00:04", None, 20))
        assert closed == ["bms"] and "BB:00:00:00:00:01" in _bms, closed
        g["MAX_LINKS"] = 2
        _bms["BB:00:00:00:00:01"]._client.is_connected = True
        closed.clear()
        asyncio.run(_gatt_link("AA:00:00:00:00:05", None, 20))
        assert closed == ["AA:00:00:00:00:04"], closed  # oldest of the two others goes

        # Two inverters, two links: both stay open, nothing is closed.
        _bms.clear()
        _gatt.clear()
        closed.clear()
        asyncio.run(_gatt_link("AA:00:00:00:00:06", None, 20))
        asyncio.run(_gatt_link("AA:00:00:00:00:07", None, 20))
        asyncio.run(_gatt_link("AA:00:00:00:00:06", None, 20))
        assert closed == [] and sorted(_gatt) == ["AA:00:00:00:00:06", "AA:00:00:00:00:07"], (closed, list(_gatt))

        # Connecting with another link open keeps failing: one link at a time.
        g["_establish"] = refused
        for _ in range(CROWDED_FAILURES):
            try:
                asyncio.run(_gatt_link("AA:00:00:00:00:08", None, 20))
            except RuntimeError:
                pass
        assert g["_single"] is True
        g["_establish"] = lambda _d, a: _ok(a)
        closed.clear()
        asyncio.run(_gatt_link("AA:00:00:00:00:08", None, 20))
        # 06 was closed to make room for the failed tries; 07 goes now.
        assert list(_gatt) == ["AA:00:00:00:00:08"] and closed == ["AA:00:00:00:00:07"], (closed, list(_gatt))
    finally:
        g.update(saved)
        g.update(_single=False, _crowded=0)
        _gatt.clear()
        _seen.clear()
        _bms.clear()


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        _self_test()
        sys.exit(0)
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
