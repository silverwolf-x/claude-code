export function requireFormat(valid, detail) {
  if (!valid) throw new Error(`UNSUPPORTED_LAYOUT: ${detail}`);
}

export function range(buffer, offset, size, label) {
  requireFormat(Number.isSafeInteger(offset) && Number.isSafeInteger(size)
    && offset >= 0 && size >= 0 && offset + size <= buffer.length, `${label} out of bounds`);
  return buffer.subarray(offset, offset + size);
}

export function readWindowsBunSections(exe) {
  requireFormat(exe.length >= 64 && exe.readUInt16LE() === 0x5a4d, 'expected Windows EXE');
  const peOffset = exe.readUInt32LE(60);
  const pe = range(exe, peOffset, 26, 'PE header');
  requireFormat(pe.readUInt32LE() === 0x4550 && pe.readUInt16LE(4) === 0x8664
    && pe.readUInt16LE(20) >= 2 && pe.readUInt16LE(24) === 0x20b, 'expected PE32+ win32-x64');
  const start = peOffset + 24 + pe.readUInt16LE(20);
  const sections = range(exe, start, pe.readUInt16LE(6) * 40, 'PE sections');
  const parts = [];
  for (let pos = 0; pos < sections.length; pos += 40) {
    const name = sections.toString('latin1', pos, pos + 8).replace(/\0+$/, '');
    if (!['.bun', '.bundata', '.buncode'].includes(name)) continue;
    const size = sections.readUInt32LE(pos + 8);
    const address = sections.readUInt32LE(pos + 12);
    const raw = sections.readUInt32LE(pos + 16);
    const offset = sections.readUInt32LE(pos + 20);
    requireFormat(size > 0 && size <= raw && offset >= start + sections.length
      && offset + raw <= exe.length, `invalid ${name} section`);
    parts.push({ name, address, size, offset, raw, executable: Boolean(sections.readUInt32LE(pos + 36) & 0x20000000) });
  }
  const [first, code, last] = parts;
  if (parts.length === 1 && first.name === '.bun') {
    return { content: range(exe, first.offset, first.size, '.bun') };
  }
  requireFormat(parts.length === 3 && first.name === '.bundata' && code.name === '.buncode'
    && last.name === '.bundata' && !first.executable && code.executable && !last.executable,
    'expected .bun or split Bun data/code/data');
  for (const [left, right] of [[first, code], [code, last]]) {
    requireFormat(left.size === left.raw && left.offset + left.size === right.offset
      && left.address + left.size === right.address, 'noncontiguous Bun sections');
  }
  const size = Number(range(exe, first.offset, 8, 'Bun size').readBigUInt64LE()) + 8;
  requireFormat(size > first.size + code.size && size <= first.size + code.size + last.size,
    'invalid split Bun graph size');
  return { content: range(exe, first.offset, size, 'Bun graph'), code };
}
