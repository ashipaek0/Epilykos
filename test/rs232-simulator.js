/**
 * Simulator for RS232 protocols — creates a pseudo-terminal for testing.
 * Requires socat: sudo apt install socat
 * 
 * Usage:
 *   node test/rs232-simulator.js voltronic    # Simulate a Voltronic inverter
 *   node test/rs232-simulator.js vedirect     # Simulate Victron VE.Direct
 * 
 * Then configure Epilykos RS232 device with serial_path: /tmp/epilykos-rs232-sim
 */

const { spawn } = require('child_process');
const net = require('net');

const protocol = process.argv[2] || 'voltronic';
const ptyPath = '/tmp/epilykos-rs232-sim';

console.log(`RS232 Simulator: ${protocol}`);
console.log(`PTY: ${ptyPath}`);

// ── Protocol Handlers ───────────────────────────────────────────────────

/**
 * A Voltronic / Axpert unit: each command arrives as text + two CRC bytes + CR, and each reply is "(" + fields + CRC +
 * CR, as in Voltronic's protocol documents. Self-contained (it runs in its own process). The command is the longest
 * known one the line starts with: CRC bytes can be ordinary letters (QMOD's CRC starts with "I").
 */
function voltronicHandler(input) {
  const crc16 = buf => {
    let crc = 0;
    for (const byte of buf) {
      crc ^= byte << 8;
      for (let i = 0; i < 8; i++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    return crc;
  };
  const adjust = b => ([0x28, 0x0d, 0x0a].includes(b) ? b + 1 : b);
  const frame = text => {
    const body = Buffer.from('(' + text, 'latin1');
    const crc = crc16(body);
    return Buffer.concat([body, Buffer.from([adjust(crc >> 8), adjust(crc & 0xff), 0x0d])]);
  };
  const replies = {
    QPIGS: '230.1 50.0 230.1 50.0 1200 0950 025 410 51.20 010 085 0035 0008 200.0 51.25 00000 00010110 00 00 00850 010',
    QPIGS2: 'NAK',
    QMOD: 'L',
    QPIWS: '000000000000000000000000000000000000',
    QPIRI: '230.0 27.0 230.0 50.0 27.0 6200 6200 48.0 46.0 42.0 56.4 54.0 2 30 120 0 2 1 9 01 0 0 52.0 0 1',
    QPI: 'PI30',
    QVFW: 'VERFW:00072.70',
    QID: '92932105100000',
  };
  const line = Buffer.isBuffer(input) ? input.toString('latin1') : String(input);
  const cmd = Object.keys(replies).sort((a, b) => b.length - a.length).find(c => line.startsWith(c));
  return frame(cmd ? replies[cmd] : 'NAK');
}

function vedirectHandler(input) {
  // Simulate a VE.Direct frame every 2 seconds
  const now = Date.now();
  const frame = [
    `PID\t0x203`,
    `V\t${26200 + Math.round(Math.sin(now / 1000) * 200)}`,
    `I\t${1500 + Math.round(Math.sin(now / 500) * 100)}`,
    `VPV\t${38500 + Math.round(Math.sin(now / 800) * 500)}`,
    `PPV\t${185 + Math.round(Math.sin(now / 300) * 30)}`,
    `SOC\t${872 + Math.round(Math.sin(now / 2000) * 20)}`,
    `T\t${27 + Math.round(Math.sin(now / 1000))}`,
    `H1\t221`,
    `H5\t12345`,
    `HSDS\t42`,
    `MPPT\t2`,
    `LOAD\tON`,
    `CS\t3`,
    `Checksum\t0`,
  ];
  return frame.join('\n') + '\n';
}

// ── PTY via socat ───────────────────────────────────────────────────────

const isStreaming = protocol === 'vedirect';
const handler = isStreaming ? vedirectHandler : voltronicHandler;

const socat = spawn('socat', [
  `pty,link=${ptyPath},raw,echo=0`,
  `exec:node -e "
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin });
    const handler = ${handler.toString()};
    ${isStreaming ? `
      setInterval(() => {
        const response = handler('');
        process.stdout.write(response);
      }, 2000);
    ` : `
      rl.on('line', (line) => {
        const response = handler(line);
        process.stdout.write(response);
        process.stdout.flush?.();
      });
    `}
  "`,
]);

socat.on('error', err => {
  console.error('socat error:', err.message);
  console.log('Ensure socat is installed: sudo apt install socat');
});

console.log(`Simulator running on ${ptyPath} (${isStreaming ? 'streaming' : 'poll/response'})`);
console.log('Press Ctrl+C to stop');

process.on('SIGINT', () => {
  socat.kill();
  process.exit(0);
});
