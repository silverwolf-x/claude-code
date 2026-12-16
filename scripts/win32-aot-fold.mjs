import { instructions, requireSite } from './win32-aot-sites.mjs';

const foldLayouts = new Map([
  [5, { classifierCall: 565, scannerSize: 3306 }],
  [6, { classifierCall: 456, scannerSize: 3338 }],
]);

const originalHelper = '418d46014883c4105bc3';
const inlineHelper = 'b001ebf390535755ebb3';
const settleTest = '807838078b40507502b00683f807';
const narrow = '!info||info.isAbsorbedSilently!==!0||info.isREPL===!0';
const includeSearch = 'name===ToolSearch||task(name)';
const settle = call => `((__ccppK)=>__ccppK.isAbsorbedSilently===!0&&__ccppK.isREPL!==!0)(${call})`;

function relative(next, target) {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(target - next);
  return bytes;
}

function toolClassifier(program, { classifierCall }) {
  const { code, functionAt, layout, constantId, siteName } = program;
  const { matches, operand, stub, find, locate } = instructions(program);
  const helper = locate(Buffer.from('535755418d7e0ae8', 'hex'), pos =>
    matches(pos + 17, '7413498bb5') && matches(pos + 26, '488b442408e8') && matches(pos + 36, '7430498b9d')
    && matches(pos + 64, '4883f8fe741f4883f8ff0f95c00fb6c04883c4105bc3'), 'task-tool helper');
  const helperOwner = functionAt(helper);
  const padding = helperOwner.end - helper - 125;
  requireSite(helperOwner.start === helper && (padding === 1 || padding === 17)
    && matches(helper + 125, 'f4'.repeat(padding)), 'unknown task helper extent');
  const toolSlot = code.readUInt32LE(helper + 22);
  find('b800000000e8', constantId('ToolSearch'), 1, pos =>
    stub(pos, '4189c24f8d5c9500418b8300000600') && matches(pos + 10, '498985')
    && code.readUInt32LE(pos + 13) === toolSlot, 'ToolSearch binding');
  const expanded = matches(helper + 86, inlineHelper);
  requireSite(expanded || matches(helper + 86, originalHelper), 'unexpected task helper return');
  const call = locate(Buffer.from('4c89ffe8', 'hex'), pos => matches(pos + 8, '85c0746a498b9d')
    && pos + 8 + code.readInt32LE(pos + 4) === helper + (expanded ? 91 : 0), 'classifier task check');
  const owner = functionAt(call);
  requireSite(call === owner.start + classifierCall && matches(call + 55, 'bf') && matches(owner.start + 44, 'bf')
    && matches(call + 65, '48c7403007000000418d560648895018488950204889502848895038488950404889504848c740500700000048894858'),
    'unexpected task tool classification');
  const standard = layout(operand(owner.start + 44)).names;
  const task = layout(operand(call + 55)).names;
  for (const fields of [standard, task]) {
    requireSite(fields.get(48) === 'isCollapsible' && fields.get(56) === 'isREPL'
      && fields.get(80) === 'isAbsorbedSilently', 'unknown tool flag layout');
  }
  let searchReads = 0;
  for (let pos = call; pos < owner.end - 10; pos++) {
    if (code[pos] === 0xbf && code[pos + 5] === 0xe8 && siteName(operand(pos)) === 'isSearchOrReadCommand') searchReads++;
  }
  requireSite(task.get(88) === 'popsOutOnError' && searchReads === 2, 'missing tool classifier fields');
  return {
    owner, expanded,
    changes: [
      { owner: helperOwner, offset: helper + 86, bytes: Buffer.from(inlineHelper, 'hex') },
      { owner, offset: call + 4, bytes: relative(call + 8, helper + 91) },
    ],
  };
}

function admission(program, grouped) {
  const { code, functionAt, layout } = program;
  const { matches, operand, find } = instructions(program);
  const group = find('bf00000000e8', grouped, 1, pos => {
    const { start, end } = functionAt(pos);
    return (end - start === 4610 && pos === start + 3223) || (end - start === 3582 && pos === start + 2381);
  }, 'grouped tool admission');
  const owner = functionAt(group);
  const legacy = owner.end - owner.start === 3582;
  const guard = owner.start + 47;
  const reject = group - 43;
  const spill = legacy ? '' : '4c897de0';
  const fields = layout(operand(group + 331)).names;
  const folded = layout(operand(group - (legacy ? 646 : 581))).names;
  requireSite(matches(reject, '418d4602488b5df04c8b7df8c9c3') && matches(group + 331, 'bf')
    && matches(group + 674, 'bf') && operand(group + 331) === operand(group + 674)
    && fields.get(72) === 'isAbsorbedSilently' && fields.get(48) === 'isREPL'
    && fields.get(legacy ? 136 : 144) === 'input' && folded.get(legacy ? 144 : 152) === 'toolUseIds'
    && folded.get(legacy ? 160 : 168) === 'readPaths', 'unexpected tool group layout');
  const before = `418d56024989d7${spill}4983ff0a0f86`;
  const after = Buffer.concat([Buffer.from([0xe9]), relative(guard + 5, reject),
    Buffer.from(`8a42483a423076f34989d7${spill}90`, 'hex')]);
  const expanded = code.subarray(guard, guard + after.length).equals(after);
  const next = guard + after.length;
  requireSite(matches(next, legacy ? '498b8788000000' : '498b8790000000')
    && (expanded || (matches(guard, before) && next + code.readInt32LE(next - 4) === reject)),
    'unexpected tool admission guard');
  const changes = [{ owner, offset: guard, bytes: after }];
  const paths = [[428, '4c89e2e9', 4, 5], [440, '418d5602e9', 4, 0], [761, '4c89e24989d7e9', 7, 5]];
  for (const [delta, prefix, original, replacement] of paths) {
    const offset = group + delta + prefix.length / 2;
    requireSite(matches(group + delta, prefix)
      && offset + 4 + code.readInt32LE(offset) === guard + (expanded ? replacement : original),
    'unexpected tool admission predecessor');
    changes.push({ owner, offset, bytes: relative(offset + 4, guard + replacement) });
  }
  return { expanded, changes };
}

function settleScanner(program, classifier, grouped, { scannerSize }) {
  const { code, functionAt, textOffset, siteName } = program;
  const { matches, operand, find } = instructions(program);
  const recap = find('bf00000000e8', textOffset('recap_fold'), 1, pos =>
    functionAt(pos).start === pos - 1446 && operand(pos + 403) === grouped, 'fold settle scanner');
  const owner = functionAt(recap);
  const { start } = owner;
  requireSite(owner.end === start + scannerSize && operand(start + 2711) === textOffset('redacted_thinking')
    && [[191, 'name'], [204, 'input'], [1991, 'messages'], [2128, 'input'], [2178, 'toolName']]
      .every(([delta, field]) => siteName(operand(start + delta)) === field), 'unexpected settle inputs');
  const changes = [];
  const expanded = matches(start + 230, settleTest);
  for (const [delta, branch, tail] of [[230, '20', '0f84e1070000'], [2201, '32', '7432']]) {
    const offset = start + delta;
    const test = expanded ? settleTest : `488b40304985456874${branch}4883f807`;
    requireSite(code[offset - 5] === 0xe8 && offset + code.readInt32LE(offset - 4) === classifier.start
      && matches(offset, `${test}${tail}4883f80a0f86`), 'unexpected settle classification');
    changes.push({ owner, offset, bytes: Buffer.from(settleTest, 'hex') });
  }
  return { expanded, changes };
}

export function recoverFolding(program) {
  const layout = foldLayouts.get(program.format);
  requireSite(layout, 'unknown fold layout');
  const grouped = program.textOffset('grouped_tool_use');
  const classifier = toolClassifier(program, layout);
  const admit = admission(program, grouped);
  const scanner = settleScanner(program, classifier.owner, grouped, layout);
  const expanded = classifier.expanded;
  requireSite(admit.expanded === expanded && scanner.expanded === expanded, 'partial fold patch');
  const calls = ['classify(block.name,block.input,tools)', 'classify(message.toolName,input,tools)'];
  const checks = calls.map(call => expanded ? settle(call) : `${call}.isCollapsible`);
  const source = [
    'function task(name){return fullscreen()&&name===ToolSearch||taskTools.includes(name)}',
    `function classify(name,input,tools){if(${expanded ? includeSearch : 'task(name)'})return {isCollapsible:!0,isREPL:!1,isAbsorbedSilently:!0,popsOutOnError:taskTools.includes(name)};tool.isSearchOrReadCommand(input)}`,
    `function admit(message,tools){let info=message.type==="grouped_tool_use"?grouped(message,tools):single(message,tools);if(${expanded ? narrow : '!info'})return null;return {isAbsorbedSilently:info.isAbsorbedSilently,toolUseIds,readPaths}}`,
    `function scan(messages,tools,pending){if(block.type==="redacted_thinking")checkThinking();if(block.type==="tool_use"&&${checks[0]})skip();if(message.type==="recap_fold")skip();if(message.type==="grouped_tool_use"&&${checks[1]})skip();return-1}`,
  ].join('\n');
  function lower(edits) {
    const expected = [narrow, includeSearch, ...calls.map(settle)];
    requireSite(!expanded && edits.length === expected.length && edits.every((edit, index) => edit.text === expected[index]),
      'unexpected fold edits');
    return [
      ...admit.changes.map(change => ({ ...change, site: 'admission-guard' })),
      ...classifier.changes.map(change => ({ ...change, site: 'toolsearch-call' })),
      ...scanner.changes.map(change => ({ ...change, site: 'settle-rule' })),
    ];
  }
  return { source, owner: classifier.owner, lower };
}
