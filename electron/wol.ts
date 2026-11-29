// Wake-on-LAN: a magic packet is 6 × 0xFF followed by the target MAC 16 times, sent as a UDP broadcast.
import dgram from 'dgram';
import dns from 'dns';
import os from 'os';
import { execFile } from 'child_process';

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

/** Find `ip` in `arp -a` / `ip neigh` output and return its MAC as AA:BB:CC:DD:EE:FF, else null. */
export function parseArpTable(output: string, ip: string): string | null {
  const ipToken = new RegExp(`(^|[^\\d.])${ip.replace(/\./g, '\\.')}([^\\d.]|$)`);
  for (const line of output.split('\n')) {
    if (!ipToken.test(line)) continue;
    const m = line.match(/\b[0-9a-f]{1,2}(?:[:-][0-9a-f]{1,2}){5}\b/i);
    if (!m) continue;
    const octets = m[0].split(/[:-]/).map((o) => o.padStart(2, '0').toUpperCase());
    // Broadcast/multicast (low bit of the first octet) and all-zero entries are not a host
    if (parseInt(octets[0], 16) & 1 || octets.every((o) => o === '00')) continue;
    return octets.join(':');
  }
  return null;
}

/** MAC of an on-link IPv4 host from the OS neighbour table. Routed and VPN hosts have no entry, so they give null. */
export function lookupMac(host: string): Promise<string | null> {
  return new Promise((resolve) => {
    dns.lookup(host, { family: 4 }, (err, ip) => {
      if (err || !ip) return resolve(null);
      const [cmd, args]: [string, string[]] = process.platform === 'linux' ? ['ip', ['neigh']] : ['arp', ['-a']];
      execFile(cmd, args, { windowsHide: true }, (e, stdout) => resolve(e ? null : parseArpTable(String(stdout), ip)));
    });
  });
}
