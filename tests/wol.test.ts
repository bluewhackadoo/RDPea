import { test, expect } from 'bun:test';
import { buildMagicPacket, directedBroadcast } from '../electron/wol';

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
