import assert from 'node:assert/strict';
import test from 'node:test';
import { readWindowsBunSections } from '../scripts/windows-bun.mjs';

function windowsImage(names) {
  const exe = Buffer.alloc(512 + names.length * 512);
  exe.write('MZ');
  exe.writeUInt32LE(64, 60);
  exe.write('PE', 64);
  exe.writeUInt16LE(0x8664, 68);
  exe.writeUInt16LE(names.length, 70);
  exe.writeUInt16LE(240, 84);
  exe.writeUInt16LE(0x20b, 88);
  for (const [i, name] of names.entries()) {
    const pos = 328 + i * 40;
    exe.write(name, pos);
    exe.writeUInt32LE(512, pos + 8);
    exe.writeUInt32LE(4096 + 512 * i, pos + 12);
    exe.writeUInt32LE(512, pos + 16);
    exe.writeUInt32LE(512 + 512 * i, pos + 20);
    exe.writeUInt32LE(name === '.buncode' ? 0x60000020 : 0x40000040, pos + 36);
  }
  exe.writeBigUInt64LE(BigInt(exe.length - 520), 512);
  return exe;
}

test('readWindowsBunSections returns a single graph or a contiguous split graph without trailing PE data', () => {
  const single = windowsImage(['.bun']);
  assert.deepEqual(readWindowsBunSections(single).content, single.subarray(512));
  const split = windowsImage(['.bundata', '.buncode', '.bundata']);
  split.writeBigUInt64LE(1517n, 512);
  split.write('suffix', split.length - 11);
  const { content, code } = readWindowsBunSections(split);
  assert.deepEqual(content, split.subarray(512, split.length - 11));
  assert.equal(code.offset, 1024);
  assert.equal(code.size, 512);
  for (const [offset, value] of [
    [68, 0xaa64], [368 + 12, 4609], [368 + 20, 1023], [368 + 36, 0x40000040],
    [328 + 8, 513], [408 + 16, 513], [512, 1016], [512, 1529],
  ]) {
    const invalid = Buffer.from(split);
    invalid.writeUInt32LE(value, offset);
    assert.throws(() => readWindowsBunSections(invalid), /UNSUPPORTED_LAYOUT/);
  }
  for (const names of [['.bun', '.bun'], ['.bundata', '.buncode'], ['.buncode', '.bundata', '.bundata']]) {
    assert.throws(() => readWindowsBunSections(windowsImage(names)), /UNSUPPORTED_LAYOUT/);
  }
  assert.throws(() => readWindowsBunSections(split.subarray(0, 399)), /UNSUPPORTED_LAYOUT/);
});
