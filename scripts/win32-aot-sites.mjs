function allocationPrefix(format) {
  const table = format === 6 ? 'b8230000' : 'a8250000';
  return `4d8b8d${table}4d6314b94f8d4c11e04d8b5110498b`;
}
const storeString = '458b9cbd000006004585db74094f8d1cde4c89';
const loadString = new Map([
  [0xb9, '458b9c8d000006004585db74054b8d0cdec3'],
  [0xba, '458b9c95000006004585db74054b8d14dec3'],
]);

export function requireSite(valid, message) {
  if (!valid) throw new Error(`AOT: ${message}`);
}

export function unique(items, label) {
  requireSite(items.length === 1, `expected one ${label}, found ${items.length}`);
  return items[0];
}

export function instructions({ code, sharedSize }) {
  const matches = (pos, hex) => code.toString('hex', pos, pos + hex.length / 2) === hex;
  const operand = pos => code.readUInt32LE(pos + 1);

  function stub(pos, prefix) {
    if (pos < sharedSize || pos + 10 > code.length || code[pos + 5] !== 0xe8) return false;
    const target = pos + 10 + code.readInt32LE(pos + 6);
    return target >= 0 && target + prefix.length / 2 <= sharedSize && matches(target, prefix);
  }

  function locate(needle, predicate, label) {
    const candidates = [];
    for (let pos = code.indexOf(needle, sharedSize); pos >= 0; pos = code.indexOf(needle, pos + 1)) {
      if (predicate(pos)) candidates.push(pos);
    }
    return unique(candidates, label);
  }

  function find(hex, id, prefixSize, predicate, label) {
    const needle = Buffer.from(hex, 'hex');
    needle.writeUInt32LE(id, prefixSize);
    return locate(needle, predicate, label);
  }

  function staticName(pos) {
    const displacement = code.readInt32LE(pos + 3);
    requireSite(displacement < 0 && displacement % 8 === 0, 'invalid static slot');
    return `slot_${-displacement}`;
  }

  function fallbackValue(pos, expected) {
    if (matches(pos, '48c7c0')) return code.readInt32LE(pos + 3);
    requireSite(matches(pos, '498b85'), 'unsupported fallback value');
    const slot = code.readUInt32LE(pos + 3);
    const init = find('49c78500000000', slot, 3, () => true, 'static initializer');
    requireSite(code.readInt32LE(init + 7) === expected, `expected a ${expected} fallback`);
    return staticName(pos);
  }

  return { matches, operand, stub, find, locate, staticName, fallbackValue };
}

function lowerFallback(offset, right, edit) {
  const number = JSON.parse(edit.text);
  requireSite(edit.start === right.start && edit.end === right.end
    && Number.isInteger(number) && number > 0 && number <= 0x7fffffff, 'unsupported fallback edit');
  const bytes = Buffer.from('48c7c000000000', 'hex');
  bytes.writeInt32LE(number, 3);
  return { offset, bytes };
}

export function recoverGlobalBindings(program) {
  const { code, sharedSize, constant, constantId, layout } = program;
  const { matches, operand, stub, find } = instructions(program);
  const allocate = allocationPrefix(program.format);
  const allocateRax = `${allocate}4218493b4220`;
  const allocateRcx = `${allocate}4a18493b4a20`;

  function storeSlot(pos, register) {
    requireSite(code[pos] === 0xbf && stub(pos, storeString + register), 'unknown string store');
    const target = pos + 10 + code.readInt32LE(pos + 6);
    requireSite(target + 22 <= sharedSize && code[target + 21] === 0xc3, 'invalid string store stub');
    return code[target + 20];
  }

  const contextPos = find('bf00000000e8', constantId('Global'), 1, pos =>
    code[pos - 10] === 0xbf && stub(pos - 10, allocateRcx)
    && stub(pos, `${storeString}59`) && matches(pos + 10, '488941'), 'Global context');
  const owner = program.functionAt(contextPos);
  const parentPos = contextPos - 10;
  requireSite(contextPos + 14 <= owner.end && parentPos >= owner.start, 'context crosses function boundary');
  const parent = layout(operand(parentPos)).names;
  requireSite(parent.size === 2 && parent.get(storeSlot(contextPos, '59')) === 'context'
    && parent.get(code[contextPos + 13]) === 'bindings', 'unexpected context layout');

  let start = parentPos - 10;
  while (start >= owner.start && !(code[start] === 0xbf && stub(start, allocateRax))) start--;
  requireSite(start >= owner.start, 'missing bindings allocation');
  const { shape, names } = layout(operand(start));
  const fields = new Map();
  const registers = new Map();
  function store(slot, instruction) {
    const key = names.get(slot);
    requireSite(key && !fields.has(key) && instruction !== undefined, `unresolved slot ${slot}`);
    const id = operand(instruction);
    const value = constant(id);
    requireSite(value !== null, `unsupported string constant ${id}`);
    fields.set(key, { value, id, offset: instruction + 1 });
  }

  let pos = start + 10;
  const tail = program.format === 6 ? parentPos - 28 : parentPos;
  while (pos < tail) {
    const opcode = code[pos];
    if (opcode === 0xbf) {
      store(storeSlot(pos, '58'), pos);
      pos += 10;
    } else if (loadString.has(opcode) && stub(pos, loadString.get(opcode))) {
      registers.set(opcode, pos);
      pos += 10;
    } else if (matches(pos, '488948') || matches(pos, '488950')) {
      store(code[pos + 3], registers.get(code[pos + 2] === 0x48 ? 0xb9 : 0xba));
      pos += 4;
    } else {
      throw new Error(`AOT keybindings: unsupported instruction at code+${pos}`);
    }
  }
  requireSite(pos === tail, 'misaligned bindings initializer');
  if (program.format === 6) {
    requireSite(matches(tail, 'c7400800000600b9') && stub(tail + 7, loadString.get(0xb9))
      && matches(tail + 17, '48894870c7400c') && code.readInt32LE(tail + 24) === -shape,
      'unexpected bindings shape transition');
    store(code[tail + 20], tail + 7);
  }
  requireSite(fields.size === names.size, 'incomplete object initializer');
  const bindings = Object.fromEntries(Array.from(fields, ([key, field]) => [key, field.value]));
  const source = `(${JSON.stringify({ context: constant(operand(contextPos)), bindings })})`;
  function lower(node, edit) {
    const field = fields.get(node.key.value);
    requireSite(node.key.value === 'ctrl+c' && field?.value === node.value.value
      && edit.start === node.value.start && edit.end === node.value.end, 'unexpected binding edit');
    requireSite(Array.from(fields.values()).filter(item => item.offset === field.offset).length === 1,
      'shared string operand');
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(constantId(JSON.parse(edit.text)));
    return { offset: field.offset, bytes };
  }
  return { source, shape, owner, lower };
}

export function recoverReadLimit(program) {
  const { code, identifierId, layout, functionAt } = program;
  const { matches, operand, stub, find, staticName, fallbackValue } = instructions(program);
  const key = identifierId('defaultFileReadingLimits');
  const allocateRsi = `${allocationPrefix(program.format)}7218493b7220`;
  const assignment = find('41ba00000000e8', key, 2, pos =>
    code[pos - 28] === 0xbf && stub(pos - 28, allocateRsi)
    && matches(pos - 18, '48895e') && matches(pos - 14, '488946'), 'defaultFileReadingLimits assignment');
  const owner = functionAt(assignment);
  const object = assignment - 28;
  const fallback = object - 31;
  const getOverride = fallback - 11;
  const loadSize = getOverride - 10;
  requireSite(owner.start <= loadSize && assignment + 11 <= owner.end && matches(loadSize, '498b9d')
    && matches(getOverride - 3, '4989d7e8') && matches(fallback - 6, '498545d87513')
    && matches(fallback + 7, '493b45987d4c89c049034560493b5d987d4689db49035d60')
    && matches(object + 18, '4c89f8498d95'), 'unrecognized nullish fallback');
  const target = getOverride + 5 + code.readInt32LE(getOverride + 1);
  const override = functionAt(target);
  requireSite(target === override.start, 'override call does not target a function entry');
  const { shape, names } = layout(operand(object));
  requireSite(names.size === 2 && names.get(code[object + 13]) === 'maxSizeBytes'
    && names.get(code[object + 17]) === 'maxTokens', 'unexpected read limit fields');

  const value = fallbackValue(fallback, 25000);
  const source = `({defaultFileReadingLimits:{maxSizeBytes:${staticName(loadSize)},maxTokens:fn_${override.index}()??${value}}})`;
  function lower(node, edit) {
    requireSite(node.key.name === 'maxTokens', 'unexpected read limit property');
    return lowerFallback(fallback, node.value.right, edit);
  }
  return { source, shape, owner, lower };
}

export function recoverCleanupPeriod(program) {
  const { code, functionAt, siteName, doubleAt } = program;
  const { matches, operand, stub, locate, fallbackValue } = instructions(program);
  const getProperty = '498555680f85f4030000450fb74c3d00478ba4cd';
  const checkDays = Buffer.from('493b456072294889c185c9743f4883fb0a74134889c14821d9493b4d60723339c37d034889d84889c75be9', 'hex');
  const check = locate(checkDays, pos => code[pos - 35] === 0xbf && stub(pos - 35, getProperty)
    && siteName(operand(pos - 35)) === 'cleanupPeriodDays', 'retention cutoff');
  const owner = functionAt(check);
  const fallback = check - 19;
  requireSite(check - 35 >= owner.start && check + checkDays.length + 4 <= owner.end
    && matches(fallback - 6, '498545d87513') && matches(fallback + 7, '493b45987dc989c049034560'),
    'unexpected cleanupPeriodDays fallback');
  const branch = check + checkDays.length;
  const target = branch + 4 + code.readInt32LE(branch);
  const cutoff = functionAt(target);
  requireSite(cutoff.start === target && target + 80 <= cutoff.end, 'unexpected cutoff function');
  for (const [index, expected] of [24, 60, 60, 1000].entries()) {
    const multiply = target + 48 + index * 8;
    requireSite(matches(multiply, 'f20f5905') && doubleAt(multiply + 8 + code.readInt32LE(multiply + 4)) === expected,
      'unexpected retention time unit');
  }
  const source = `(settings.cleanupPeriodDays??${fallbackValue(fallback, 30)})`;
  return { source, owner, lower: (node, edit) => lowerFallback(fallback, node.right, edit) };
}

export function recoverContextLimit(program) {
  const { code, functionAt, siteName } = program;
  const { matches, operand, locate } = instructions(program);
  const lookup = program.format === 6 ? 'a8320000b9460f0000' : '98340000b91c0f0000';
  const prologue = Buffer.from(`55498b85${lookup}488b14c84885d2744bbf`, 'hex');
  const reader = locate(prologue, pos => matches(pos + 54, '498b95') && code[pos + 61] === 0xbf
    && siteName(operand(pos + 22)) === 'DISABLE_COMPACT'
    && siteName(operand(pos + 61)) === 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'context override reader');
  const helper = functionAt(reader);
  const owner = functionAt(helper.end);
  const offset = owner.start + 24;
  requireSite(reader === helper.start && helper.end === reader + 132
    && matches(reader + 71, '4883f80a740d493b4560722285c07e03415bc3418d460a415bc3')
    && matches(owner.start, '415753564883ec10493b65280f82e80100004889fb4989d7')
    && matches(offset + 15, '4c89fa4889df488b742410e8')
    && offset + 15 + 459 + 8 <= owner.end && matches(offset + 15 + 459, '4883c4185b415fc3'),
    'unexpected context resolver');
  const original = matches(offset, 'e85fffffff4883f80a0f85cb010000');
  requireSite(original || (code[offset] === 0xb8 && matches(offset + 5, '4903456090e9cb010000')
    && operand(offset) > 0 && operand(offset) <= 0x7fffffff), 'unexpected context override branch');
  const read = `fn_${helper.index}`;
  const helperSource = `function ${read}(){if(enabled(env.DISABLE_COMPACT)){let value=settings.CLAUDE_CODE_MAX_CONTEXT_TOKENS;if(value!==void 0&&value>0)return value}}`;
  const state = body => `${helperSource}\nfunction fn_${owner.index}(model,context,options){${body}}`;
  const source = state(original ? `let value=${read}();if(value!==void 0)return value;` : `return ${operand(offset)};`);
  function lower(node, edit) {
    const text = 'var __ccppCtx=+process.env.CLAUDE_CODE_CONTEXT_LIMIT;if(Number.isFinite(__ccppCtx)&&__ccppCtx>0)return __ccppCtx;';
    requireSite(original && edit.text === text && edit.start === node.body.start + 1 && edit.end === edit.start,
      'unexpected context patch contract');
    const tokens = Number(process.env.CLAUDE_CODE_CONTEXT_LIMIT);
    requireSite(Number.isInteger(tokens) && tokens > 0 && tokens <= 0x7fffffff,
      'set CLAUDE_CODE_CONTEXT_LIMIT to an integer from 1 to 2147483647 before compiling context-limit');
    const bytes = Buffer.from('b8000000004903456090e9cb010000', 'hex');
    bytes.writeUInt32LE(tokens, 1);
    return { offset, bytes, loweredSource: state(`return ${tokens};`), binding: { CLAUDE_CODE_CONTEXT_LIMIT: tokens } };
  }
  return { source, owner, lower };
}

export function recoverEffort(program) {
  const { code, functionAt, constantId, siteName } = program;
  const { matches, operand, stub, find } = instructions(program);
  const stringRdi = '458b9cbd000006004585db74054b8d3cdec3';
  const stringR15 = '478b9cbd000006004585db74054f8d3cdec3';
  const key = constantId('xhigh_effort');
  const prefix = find('bf00000000e8', constantId('claude-3-'), 1, pos =>
    stub(pos, stringRdi) && matches(pos + 10, '488b44240841ba') && siteName(operand(pos + 16)) === 'includes'
    && matches(pos + 63, 'bf') && operand(pos + 63) === key && stub(pos + 63, stringRdi), 'xhigh model list');
  const owner = functionAt(prefix);
  const { start } = owner;
  requireSite(prefix === start + 199 && owner.end === start + 644
    && matches(start, '4157534883ec18493b65280f826d0200004889fbe8')
    && matches(start + 89, '0f85f1010000') && matches(start + 592, '418d46064883c4185b415fc3')
    && matches(start + 336, '41bf') && operand(start + 337) === key && stub(start + 337, stringR15)
    && matches(start + 423, 'be') && operand(start + 423) === key && stub(start + 423, '458b9cb5000006004585db74054b8d34dec3')
    && operand(start + 536) === constantId('xhigh') && stub(start + 536, stringRdi), 'unknown xhigh resolver');
  const offset = start + 95;
  const enabled = matches(offset, 'e98b01000090');
  requireSite(matches(start + 495, '418d46074883c4185b415fc3418d46064883c4185b415fc3')
    && (enabled || (matches(offset, '41bf') && operand(offset + 1) === key && stub(offset + 1, stringR15))),
    'unexpected xhigh capability branch');
  const name = `fn_${owner.index}`;
  const state = body => `function ${name}(model){if(effortRejected(model))return!1;${body}}`;
  const source = state(enabled ? 'return!0;' : 'let override=capability(model,"xhigh_effort");if(override!==void 0)return override;if(model.includes("claude-3-"))return!1;');
  function lower(node, edit) {
    requireSite(!enabled && node.id.name === name && edit.start === node.body.start
      && edit.end === node.body.end && edit.text === '{return!0}', 'unknown effort edit');
    return { offset, bytes: Buffer.from('e98b01000090', 'hex'), loweredSource: state('return!0;') };
  }
  return { owner, source, lower };
}
