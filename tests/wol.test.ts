import { test, expect } from 'bun:test';
import { buildMagicPacket, directedBroadcast, parseArpTable } from '../electron/wol';

test('magic packet: 6×FF then MAC×16, any common separator', () => {
  const mac = Buffer.from('001122aabbcc', 'hex');
  for (const s of ['00:11:22:AA:BB:CC', '00-11-22-aa-bb-cc', '0011.22aa.bbcc', '001122aabbcc']) {
    const p = buildMagicPacket(s)!;
    expect(p.length).toBe(102);
    expect(p.subarray(0, 6)).toEqual(Buffer.alloc(6, 0xff));
    for (let i = 0; i < 16; i++) expect(p.subarray(6 + i * 6, 12 + i * 6)).toEqual(mac);
  }
});

test('invalid MACs are rejected', () => {
  for (const s of ['', '00:11:22:aa:bb', '00:11:22:aa:bb:cc:dd', 'zz:11:22:aa:bb:cc', 'palm.kra']) {
    expect(buildMagicPacket(s)).toBeNull();
  }
});

test('directed broadcast address', () => {
  expect(directedBroadcast('192.168.1.42', '255.255.255.0')).toBe('192.168.1.255');
  expect(directedBroadcast('172.20.5.9', '255.255.240.0')).toBe('172.20.15.255');
  expect(directedBroadcast('10.1.2.3', '255.0.0.0')).toBe('10.255.255.255');
});

test('ARP table lookup: Windows, macOS and Linux formats', () => {
  const win = `
Interface: 192.168.2.37 --- 0x7
  Internet Address      Physical Address      Type
  192.168.2.1           e4-38-83-9a-b1-60     dynamic
  192.168.2.14          4c-60-ad-40-26-da     dynamic
  192.168.2.255         ff-ff-ff-ff-ff-ff     static
  224.0.0.22            01-00-5e-00-00-16     static`;
  expect(parseArpTable(win, '192.168.2.14')).toBe('4C:60:AD:40:26:DA');
  expect(parseArpTable(win, '192.168.2.1')).toBe('E4:38:83:9A:B1:60'); // not confused with .14
  expect(parseArpTable(win, '192.168.2.255')).toBeNull();              // broadcast
  expect(parseArpTable(win, '224.0.0.22')).toBeNull();                 // multicast
  expect(parseArpTable(win, '192.168.2.37')).toBeNull();               // our own interface line
  expect(parseArpTable(win, '10.0.0.9')).toBeNull();                   // routed host: no entry
  expect(parseArpTable('? (192.168.1.5) at 0:11:22:aa:b:cc on en0 ifscope [ethernet]', '192.168.1.5')).toBe('00:11:22:AA:0B:CC');
  expect(parseArpTable('? (192.168.1.6) at (incomplete) on en0', '192.168.1.6')).toBeNull();
  expect(parseArpTable('192.168.1.7 dev eth0 lladdr 00:11:22:aa:bb:cc REACHABLE', '192.168.1.7')).toBe('00:11:22:AA:BB:CC');
});
