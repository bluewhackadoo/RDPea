// Wake-on-LAN: a magic packet is 6 × 0xFF followed by the target MAC 16 times, sent as a UDP broadcast.
import dgram from 'dgram';
import os from 'os';

const WOL_PORT = 9;

/** Accepts AA:BB:CC:DD:EE:FF, AA-BB-…, AABB.CCDD.EEFF or bare hex. Returns null if not a MAC. */
export function buildMagicPacket(mac: string): Buffer | null {
  const hex = mac.replace(/[:\-.\s]/g, '');
  if (!/^[0-9a-f]{12}$/i.test(hex)) return null;
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(Buffer.from(hex, 'hex'))]);
}

export function directedBroadcast(address: string, netmask: string): string {
  const a = address.split('.').map(Number);
  const m = netmask.split('.').map(Number);
  return a.map((octet, i) => (octet | (~m[i] & 0xff))).join('.');
}

// 255.255.255.255 only leaves through the default interface, so also hit every NIC's own subnet
// (machines with Hyper-V / VPN adapters would otherwise broadcast into the wrong network).
function broadcastTargets(): string[] {
  const targets = new Set(['255.255.255.255']);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) targets.add(directedBroadcast(a.address, a.netmask));
    }
  }
  return [...targets];
}

/** Fire-and-forget. Returns false only when the MAC is invalid. */
export function sendWakeOnLan(mac: string): boolean {
  const packet = buildMagicPacket(mac);
  if (!packet) return false;
  const sock = dgram.createSocket('udp4');
  const close = () => { try { sock.close(); } catch { /* already closed */ } };
  sock.on('error', close);
  sock.bind(() => {
    sock.setBroadcast(true);
    const targets = broadcastTargets();
    let pending = targets.length;
    for (const addr of targets) {
      sock.send(packet, WOL_PORT, addr, () => { if (--pending === 0) close(); });
    }
  });
  return true;
}
