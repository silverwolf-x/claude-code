import { HAS_COMPILED_PROGRAM, parseBunDataFromSection } from './bun-sea-extract.mjs';
import { range, readWindowsBunSections, requireFormat } from './windows-bun.mjs';

function compiledImage(exe) {
  const { content, code } = readWindowsBunSections(exe);
  const { offsets, bunData } = parseBunDataFromSection(content);
  const { flags, byteCount, modulesPtr, entryPointId } = offsets;
  requireFormat(flags & HAS_COMPILED_PROGRAM, 'no Bun AOT program; use the JS extractor');
  requireFormat(!(flags & ~0x417f), `unknown Bun records (flags=0x${flags.toString(16)})`);
  const graph = range(bunData, 0, byteCount, 'Bun graph');
  const count = modulesPtr.length / 52;
  requireFormat(Number.isInteger(count) && entryPointId < count, 'invalid Bun module index');
  let cursor = modulesPtr.offset + modulesPtr.length;
  if (flags & 0x20) cursor += count * 4;
  if (flags & 0x40) cursor += 4 + range(graph, cursor, 4, 'builtins').readUInt32LE() * 12;
  if (flags & 0x100) cursor += 4;
  const record = range(graph, cursor, 16, 'CompiledProgramRecord');
  const image = range(graph, record.readUInt32LE(), record.readUInt32LE(4), 'compiled image');
  requireFormat(record.readUInt32LE(8) > 0 && record.readUInt32LE(8) <= count
    && record.readUInt32LE() + image.length <= modulesPtr.offset, 'invalid compiled program');
  const format = code ? 6 : 5;
  const sectionCount = code ? 28 : 27;
  requireFormat(image.length >= 112 + sectionCount * 8 + 248 && image.toString('latin1', 0, 8) === 'BUNAOT01'
    && image.readBigUInt64LE(32) === BigInt(image.length) && image.readUInt32LE(72) === format,
    `expected BUNAOT01 format ${format}`);
  if (code) {
    requireFormat(image.byteOffset - exe.byteOffset + Number(image.readBigUInt64LE(40)) === code.offset
      && image.readBigUInt64LE(64) === BigInt(code.size), 'mismatched .buncode mapping');
  }
  return { image, format, sectionCount };
}

export function openWindowsAot(exe) {
  const { image, format, sectionCount } = compiledImage(exe);
  const sectionEnd = 112 + sectionCount * 8;
  const counts = range(image, sectionEnd, 248, 'image metadata');
  const codeOffset = Number(image.readBigUInt64LE(40));
  const code = range(image, codeOffset, Number(image.readBigUInt64LE(48)), 'code');
  const functionCount = counts.readUInt32LE(0);
  const functionEnd = counts.readUInt32LE(8);
  const sharedSize = counts.readUInt32LE(16);
  const executableSize = Number(image.readBigUInt64LE(64));
  requireFormat(sharedSize < functionEnd && functionEnd <= executableSize && executableSize <= code.length,
    'invalid code ranges');
  const sections = [];
  let end = sectionEnd + counts.length;
  for (let pos = 112; pos < sectionEnd; pos += 8) {
    const offset = image.readUInt32LE(pos);
    const bytes = image.readUInt32LE(pos + 4);
    requireFormat(offset >= end && offset + bytes <= codeOffset, 'invalid image section order');
    sections.push(range(image, offset, bytes, 'image section'));
    end = offset + bytes;
  }
  const starts = sections[1];
  const text = sections[13];
  const constants = sections[15];
  const namesOfSites = sections[16];
  const headers = sections[17];
  const tables = sections[22];
  const identifiers = counts.readUInt32LE(228);
  const placed = counts.readUInt32LE(244);
  const stringCount = constants.length / 4 - placed;
  requireFormat(tables.length >= 412 && tables.readUInt32LE() === 0x44505943
    && tables.readUInt32LE(12) === stringCount && placed <= stringCount
    && namesOfSites.length === tables.readUInt32LE(20) * 2
    && headers.length === counts.readUInt32LE(232) * 8 && identifiers <= headers.length / 8,
    'invalid program or string tables');

  const page = bytes => Math.ceil(bytes / 16384) * 16384;
  const bindings = Math.ceil((384 * 1024 + stringCount * 4) / 8) * 8;
  const methods = page(bindings + tables.readUInt32LE(16) * 24);
  const siteBase = methods + page(tables.readUInt32LE(24)) + page(tables.readUInt32LE(20) * 16);
  const poolStart = counts.readUInt32LE(40);
  const pool = range(code, poolStart, counts.readUInt32LE(44), 'numeric constants');
  requireFormat(poolStart >= functionEnd, 'overlapping numeric constants');

  function table(index, stride) {
    const pos = 68 + index * 8;
    return range(tables, tables.readUInt32LE(pos), tables.readUInt32LE(pos + 4) * stride, `table ${index}`);
  }

  const layouts = table(2, 4);
  const allocations = table(5, 6);
  const sources = ['functionSources', 'quotedSourceGroups', 'quotedSourceRows', 'quotedSourceText'];
  const sourceCounts = Object.fromEntries(sources.map((name, index) => [name, table(39 + index, 1).length]));
  const groupsOffset = Math.floor((functionCount + 2) / 2) * 4;
  requireFormat(functionCount > 0 && groupsOffset + Math.ceil(functionCount / 32) * 4 <= starts.length,
    'invalid FunctionStarts');

  function functionStart(index) {
    if (index === functionCount) return functionEnd;
    const group = starts.readUInt32LE(groupsOffset + (index >>> 5) * 4);
    if (group >>> 31) return starts.readUInt32LE(groupsOffset + ((group & 0x7fffffff) + index % 32) * 4);
    return group + starts.readUInt16LE(index * 2);
  }

  function functionAt(offset) {
    let low = 0;
    let high = functionCount;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (functionStart(middle) <= offset) low = middle;
      else high = middle;
    }
    const start = functionStart(low);
    const end = functionStart(high);
    requireFormat(start >= sharedSize && start <= offset && offset < end && end <= functionEnd,
      'invalid function boundary');
    return { index: low, start, end };
  }

  function shortString(number) {
    const location = headers.readUInt32LE(number * 8);
    const flags = headers.readUInt32LE(number * 8 + 4);
    const length = location & 255;
    if (!(flags & 0x10000000) || !length) return null;
    const wide = flags & 0x1000000;
    return range(text, location >>> 8, length * (wide ? 2 : 1), 'string').toString(wide ? 'utf16le' : 'latin1');
  }

  function constant(number) {
    if (number < 0 || number >= stringCount) return null;
    const word = constants.readUInt32LE(number * 4);
    if (number < placed) return range(text, word >>> 7, word & 127, 'placed string').toString('latin1');
    return (word & 0x18000000) === 0x10000000 ? shortString(word & 0xffffff) : null;
  }

  function textOffset(value) {
    const number = lookup(value, constant, placed, stringCount);
    const key = constants.readUInt32LE(number * 4) & 0xffffff;
    requireFormat(!(headers.readUInt32LE(key * 8 + 4) & 0x1000000), 'expected narrow text');
    return headers.readUInt32LE(key * 8) >>> 8;
  }

  function siteName(address) {
    const pos = address - siteBase;
    if (pos < 0 || pos % 2 || pos + 2 > namesOfSites.length) return null;
    let key = namesOfSites.readUInt16LE(pos);
    if (key === 0xffff) key = range(namesOfSites, pos + 2, 4, 'wide site name').readUInt32LE();
    return key > 0 && key < identifiers ? shortString(key) : null;
  }

  function doubleAt(address) {
    return range(pool, address - poolStart, 8, 'double').readDoubleLE();
  }

  function lookup(value, decode, first, limit) {
    let result;
    for (let number = first; number < limit; number++) {
      if (decode(number) !== value) continue;
      requireFormat(result === undefined, `ambiguous string: ${value}`);
      result = number;
    }
    requireFormat(result !== undefined, `missing short string: ${value}`);
    return result;
  }

  function layout(allocation) {
    const shape = range(allocations, allocation * 6, 6, 'allocation').readUIntLE(0, 3);
    const offset = range(layouts, shape * 4, 4, 'layout index').readUInt32LE();
    const layout = range(tables, offset, 32, 'layout');
    requireFormat(shape && shape < tables.readUInt32LE(32) && layout.readUInt32LE(8) === shape,
      'invalid object shape');
    const fields = range(tables, offset + 32, layout.readUInt16LE(16) * 12, 'fields');
    const names = new Map();
    for (let pos = 0; pos < fields.length; pos += 12) {
      const key = fields.readUIntLE(pos, 3);
      const name = key < identifiers && shortString(key);
      const slot = fields.readUInt32LE(pos + 8);
      requireFormat(name && slot + 8 <= layout.readUInt32LE(12) && slot % 8 === 0 && !names.has(slot),
        'unsupported object field');
      names.set(slot, name);
    }
    return { shape, names };
  }

  return {
    code: code.subarray(0, functionEnd), sharedSize, functionAt, constant, layout, siteName, doubleAt, textOffset,
    constantId: value => lookup(value, constant, placed, stringCount),
    stringId: value => lookup(value, constant, 0, stringCount),
    identifierId: value => lookup(value, shortString, 1, identifiers),
    fileOffset: code.byteOffset - exe.byteOffset, functionCount, sourceCounts,
    format, obfuscated: Boolean(counts.readUInt32LE(48) & 1),
  };
}
