import assert from 'node:assert/strict';
import test from 'node:test';
import { openWindowsAot } from '../scripts/win32-aot.mjs';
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

function aotImage(format) {
  const codeOffset = 1024;
  const executableSize = 64;
  const sectionCount = format === 6 ? 28 : 27;
  const sectionEnd = 112 + sectionCount * 8;
  const countsSize = 248;
  const sectionsStart = sectionEnd + countsSize;
  const image = Buffer.alloc(codeOffset + executableSize + 16);
  image.write('BUNAOT01');
  image.writeBigUInt64LE(BigInt(image.length), 32);
  image.writeBigUInt64LE(BigInt(codeOffset), 40);
  image.writeBigUInt64LE(BigInt(executableSize), 48);
  image.writeBigUInt64LE(BigInt(executableSize), 64);
  image.writeUInt32LE(format, 72);
  const counts = image.subarray(sectionEnd, sectionEnd + countsSize);
  counts.writeUInt32LE(1, 0);
  counts.writeUInt32LE(20, 8);
  counts.writeUInt32LE(20, 40);
  counts.writeUInt32LE(1, 48);
  const tableOffset = sectionsStart + 8;
  image.writeUInt32LE(sectionsStart, 112);
  image.writeUInt32LE(0, 116);
  image.writeUInt32LE(sectionsStart, 120);
  image.writeUInt32LE(8, 124);
  image.writeUInt32LE(16, sectionsStart + 12);
  let offset = sectionsStart + 8;
  for (let index = 2; index < sectionCount; index++) {
    if (index === 22) {
      image.writeUInt32LE(tableOffset, 112 + index * 8);
      image.writeUInt32LE(412, 116 + index * 8);
      image.writeUInt32LE(0x44505943, tableOffset);
      offset = tableOffset + 412;
    } else {
      image.writeUInt32LE(offset, 112 + index * 8);
    }
  }

  const imageOffset = 64;
  const modulesOffset = imageOffset + image.length;
  const recordOffset = modulesOffset + 52;
  const dataSize = recordOffset + 16;
  const bunData = Buffer.alloc(dataSize + 48);
  image.copy(bunData, imageOffset);
  bunData.writeUInt32LE(0, modulesOffset);
  bunData.writeUInt32LE(0, modulesOffset + 4);
  bunData.writeUInt32LE(0, modulesOffset + 8);
  bunData.writeUInt32LE(0, modulesOffset + 12);
  bunData.writeUInt32LE(0, modulesOffset + 16);
  bunData.writeUInt32LE(0, modulesOffset + 20);
  bunData.writeUInt32LE(imageOffset, recordOffset);
  bunData.writeUInt32LE(image.length, recordOffset + 4);
  bunData.writeUInt32LE(1, recordOffset + 8);
  bunData.writeBigUInt64LE(BigInt(dataSize), dataSize);
  bunData.writeUInt32LE(modulesOffset, dataSize + 8);
  bunData.writeUInt32LE(52, dataSize + 12);
  bunData.writeUInt32LE(1 << 14, dataSize + 28);
  bunData.write('\n---- Bun! ----\n', dataSize + 32);
  const graph = Buffer.alloc(bunData.length + 8);
  graph.writeBigUInt64LE(BigInt(bunData.length));
  bunData.copy(graph, 8);
  const codeStart = imageOffset + codeOffset + 8;
  const codeEnd = codeStart + executableSize;
  const parts = format === 6 ? [
    ['.bundata', graph.subarray(0, codeStart)],
    ['.buncode', image.subarray(codeOffset, codeOffset + executableSize)],
    ['.bundata', graph.subarray(codeEnd)],
  ] : [['.bun', graph]];
  const exe = Buffer.alloc(512 + parts.reduce((size, [, data]) => size + data.length, 0));
  exe.write('MZ');
  exe.writeUInt32LE(64, 60);
  exe.write('PE', 64);
  exe.writeUInt16LE(0x8664, 68);
  exe.writeUInt16LE(parts.length, 70);
  exe.writeUInt16LE(240, 84);
  exe.writeUInt16LE(0x20b, 88);
  let rawOffset = 512;
  let virtualAddress = 4096;
  for (const [index, [name, data]] of parts.entries()) {
    const pos = 328 + index * 40;
    exe.write(name, pos);
    exe.writeUInt32LE(data.length, pos + 8);
    exe.writeUInt32LE(virtualAddress, pos + 12);
    exe.writeUInt32LE(data.length, pos + 16);
    exe.writeUInt32LE(rawOffset, pos + 20);
    exe.writeUInt32LE(name === '.buncode' ? 0x60000020 : 0x40000040, pos + 36);
    data.copy(exe, rawOffset);
    rawOffset += data.length;
    virtualAddress += data.length;
  }
  return { exe, codeStart: 512 + codeStart };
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

test('openWindowsAot accepts v5 and v6 images and rejects inconsistent headers', () => {
  for (const format of [5, 6]) {
    const fixture = aotImage(format);
    const program = openWindowsAot(fixture.exe);
    assert.equal(program.format, format);
    assert.equal(program.functionCount, 1);
    assert.equal(program.fileOffset, fixture.codeStart);
    assert.equal(program.obfuscated, true);
    assert.deepEqual(Object.values(program.sourceCounts), [0, 0, 0, 0]);
  }
  const fixture = aotImage(6);
  const wrongVersion = Buffer.from(fixture.exe);
  wrongVersion.writeUInt32LE(5, 512 + 8 + 64 + 72);
  assert.throws(() => openWindowsAot(wrongVersion), /UNSUPPORTED_LAYOUT/);
  const wrongCodeSize = Buffer.from(fixture.exe);
  wrongCodeSize.writeBigUInt64LE(63n, 512 + 8 + 64 + 64);
  assert.throws(() => openWindowsAot(wrongCodeSize), /UNSUPPORTED_LAYOUT/);
});
