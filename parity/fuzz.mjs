#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  compareWithOracle,
  createWasmRunner,
  makeRequest,
  nativeBin,
  runDockerOracle,
  runNative,
  wasmPath,
} from './run.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRng(seed) {
  const next = mulberry32(seed);
  return {
    float: () => next(),
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    bool: (p = 0.5) => next() < p,
  };
}

const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'foo', 'bar', 'baz', 'qux'];
const TAGS = ['INFO', 'WARN', 'ERROR', 'DEBUG'];

function genArithmetic(rng) {
  const a = rng.int(1, 30);
  const b = rng.int(1, 15);
  const c = rng.int(1, 9);
  const op1 = rng.pick(['+', '-', '*']);
  const op2 = rng.pick(['+', '-', '*', '/', '%']);
  const cmp = rng.pick(['<', '<=', '>', '>=', '==', '!=']);
  const shift = rng.int(0, 4);
  const script = [
    `a=${a}; b=${b}; c=${c}`,
    `echo $(( (a ${op1} b) ${op2} c )) $(( a ${cmp} b ? a + 10 : b + 20 )) $(( (a & 15) ^ (b | 3) )) $(( c << ${shift} ))`,
    `a=$((a + b))`,
    `echo "final=$a"`,
  ].join('\n');
  return { family: 'arithmetic', files: {}, stdin: '', script };
}

function genParamExp(rng) {
  const w1 = rng.pick(WORDS);
  const w2 = rng.pick(WORDS);
  const w3 = rng.pick(WORDS);
  const sep = rng.pick(['_', '-', '/']);
  const ch = rng.pick(['a', 'e', 't', 'o']);
  const rep = rng.pick(['X', 'Y', 'Z']);
  const off = rng.int(0, 3);
  const len = rng.int(2, 5);
  const script = [
    `S="${w1}${sep}${w2}${sep}${w3}"`,
    `E=""`,
    `echo "\${#S} \${E:-fallback} \${UNSET:-def}"`,
    `echo "\${S#*${sep}}|\${S##*${sep}}|\${S%${sep}*}|\${S%%${sep}*}"`,
    `echo "\${S/${ch}/${rep}}|\${S//${ch}/${rep}}|\${S:${off}:${len}}"`,
    `echo "\${S^^}|\${S,,}"`,
  ].join('\n');
  return { family: 'param-exp', files: {}, stdin: '', script };
}

function genControlFlow(rng) {
  const limit = rng.int(3, 7);
  const threshold = rng.int(2, limit);
  const items = Array.from({ length: rng.int(3, 5) }, () => rng.pick(WORDS));
  const matchWord = rng.pick(items);
  const script = [
    `acc=0`,
    `for ((i=1; i<=${limit}; i++)); do`,
    `  if [ "$i" -lt ${threshold} ]; then`,
    `    acc=$((acc + i))`,
    `  elif [ "$i" -eq ${threshold} ]; then`,
    `    acc=$((acc + 10))`,
    `  else`,
    `    acc=$((acc + i * 2))`,
    `  fi`,
    `done`,
    `echo "acc=$acc"`,
    `classify() {`,
    `  local w=$1`,
    `  case "$w" in`,
    `    ${matchWord}) echo "hit:$w" ;;`,
    `    a*|b*) echo "ab:$w" ;;`,
    `    *) echo "other:$w" ;;`,
    `  esac`,
    `}`,
    `for x in ${items.join(' ')}; do classify "$x"; done`,
  ].join('\n');
  return { family: 'control-flow', files: {}, stdin: '', script };
}

function genTextPipeline(rng) {
  const lineCount = rng.int(6, 12);
  const lines = [];
  for (let i = 0; i < lineCount; i++) {
    const tag = rng.pick(TAGS);
    const w1 = rng.pick(WORDS);
    const w2 = rng.pick(WORDS);
    const num = rng.int(1, 50);
    lines.push(`${tag}:${w1}:${w2}:${num}`);
  }
  const content = lines.join('\n') + '\n';
  const targetTag = rng.pick(TAGS);
  const stages = [];
  if (rng.bool(0.7)) {
    const flag = rng.pick(['', '-v ', '-i ']);
    stages.push(`grep ${flag}${targetTag} data.txt`);
  } else {
    stages.push('cat data.txt');
  }
  if (rng.bool(0.6)) {
    const from = rng.pick(['a', 'e', 'o']);
    const to = rng.pick(['A', 'E', 'O']);
    stages.push(`sed 's/${from}/${to}/g'`);
  }
  if (rng.bool(0.6)) {
    const f = rng.pick(['1,2', '2,3', '2']);
    stages.push(`cut -d: -f${f}`);
  }
  if (rng.bool(0.5)) {
    stages.push(rng.pick(["tr 'a-z' 'A-Z'", "tr ':' '-'"]));
  }
  stages.push(rng.pick(['sort', 'sort -r', 'sort -u']));
  if (rng.bool(0.5)) {
    stages.push(rng.pick(['uniq -c', `head -n ${rng.int(2, 5)}`, 'wc -l']));
  }
  const script = `${stages.join(' | ')}\necho "rc=$?"`;
  return { family: 'text-pipeline', files: { 'data.txt': content }, stdin: '', script };
}

function genAwk(rng) {
  const rows = [];
  const depts = ['eng', 'ops', 'sales', 'sec'];
  const n = rng.int(5, 9);
  for (let i = 0; i < n; i++) {
    rows.push(`${rng.pick(WORDS)},${rng.pick(depts)},${rng.int(10, 99)}`);
  }
  const minVal = rng.int(20, 60);
  const variant = rng.int(0, 2);
  let script;
  if (variant === 0) {
    script = `awk -F, -v m=${minVal} 'BEGIN{s=0;c=0} $3>=m {s+=$3; c++; print NR ":" $1 ":" $3} END{print "total=" s " count=" c}' rows.csv`;
  } else if (variant === 1) {
    script = `awk -F, '{ cnt[$2] += $3 } END { for (k in cnt) print k "=" cnt[k] }' rows.csv | sort`;
  } else {
    script = `awk -F, '{ printf "%-8s %03d %d\\n", tolower($1), $3, length($1) }' rows.csv`;
  }
  return { family: 'awk', files: { 'rows.csv': rows.join('\n') + '\n' }, stdin: '', script };
}

function genJq(rng) {
  const items = [];
  const count = rng.int(4, 7);
  for (let i = 0; i < count; i++) {
    items.push({
      id: i + 1,
      name: rng.pick(WORDS),
      score: rng.int(1, 100),
      active: rng.bool(0.6),
    });
  }
  const doc = JSON.stringify({ items, meta: { count } }) + '\n';
  const minScore = rng.int(10, 50);
  const filters = [
    `jq -c '[.items[] | select(.active and .score >= ${minScore}) | .name]' doc.json`,
    `jq -c '.items | sort_by(.score) | map({name, score})' doc.json`,
    `jq -c '{total: (.items | length), keys: (.meta | keys), active: ([.items[] | select(.active)] | length)}' doc.json`,
    `jq -r '.items[] | select(.score >= ${minScore}) | "\\(.id):\\(.name)"' doc.json`,
  ];
  return { family: 'jq', files: { 'doc.json': doc }, stdin: '', script: rng.pick(filters) };
}

function genVfs(rng) {
  const dir = `d_${rng.int(1, 9)}`;
  const f1 = `${rng.pick(WORDS)}.txt`;
  const f2 = `${rng.pick(WORDS)}2.txt`;
  const val1 = rng.pick(WORDS);
  const val2 = rng.pick(WORDS);
  const val3 = rng.pick(WORDS);
  const script = [
    `mkdir -p ${dir}/sub`,
    `printf '%s\\n%s\\n' '${val1}' '${val2}' > ${dir}/${f1}`,
    `printf '%s\\n' '${val3}' | tee -a ${dir}/${f1} > /dev/null`,
    `cp ${dir}/${f1} ${dir}/sub/${f2}`,
    `sed -i 's/${val1}/REPLACED/g' ${dir}/sub/${f2}`,
    `mv ${dir}/${f1} ${dir}/moved.txt`,
    `ls ${dir}`,
    `cat ${dir}/sub/${f2}`,
  ].join('\n');
  return { family: 'vfs', files: {}, stdin: '', script };
}

const GENERATORS = [
  genArithmetic,
  genParamExp,
  genControlFlow,
  genTextPipeline,
  genAwk,
  genJq,
  genVfs,
];

function parseArgs(argv) {
  const opts = {
    seed: 1,
    count: 50,
    noWasm: false,
    stopOnFail: false,
    verbose: false,
    allowDiffs: false,
    jsonReport: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seed') opts.seed = Number.parseInt(argv[++i], 10);
    else if (a.startsWith('--seed=')) opts.seed = Number.parseInt(a.slice('--seed='.length), 10);
    else if (a === '--count') opts.count = Number.parseInt(argv[++i], 10);
    else if (a.startsWith('--count=')) opts.count = Number.parseInt(a.slice('--count='.length), 10);
    else if (a === '--no-wasm') opts.noWasm = true;
    else if (a === '--stop-on-fail') opts.stopOnFail = true;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '--allow-diffs') opts.allowDiffs = true;
    else if (a === '--json-report') opts.jsonReport = argv[++i];
    else if (a.startsWith('--json-report=')) opts.jsonReport = a.slice('--json-report='.length);
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!Number.isInteger(opts.seed)) throw new Error('--seed must be an integer');
  if (!Number.isInteger(opts.count) || opts.count <= 0) throw new Error('--count must be a positive integer');
  return opts;
}

function printUsage() {
  console.log(`Usage: node parity/fuzz.mjs [options]

Options:
  --seed <N>            PRNG seed (default: 1)
  --count <N>           Number of random cases to generate (default: 50)
  --no-wasm             Skip Wasm execution and Native===Wasm verification
  --stop-on-fail        Stop after the first failing case
  --allow-diffs         Exit 0 even when differential mismatches are found
  --json-report <path>  Write JSON fuzz report to <path>
  --verbose, -v         Print every generated script
  --help, -h            Show this help message`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  if (!existsSync(nativeBin)) {
    console.error(`Missing ${nativeBin}; run ./scripts/build.sh first.`);
    process.exit(1);
  }
  if (!opts.noWasm && !existsSync(wasmPath)) {
    console.error(`Missing ${wasmPath}; run ./scripts/build.sh first.`);
    process.exit(1);
  }

  const rng = makeRng(opts.seed);
  const cases = [];
  for (let i = 0; i < opts.count; i++) {
    // Round-robin through families first so small --count covers every family, then random
    const gen = i < GENERATORS.length ? GENERATORS[i] : rng.pick(GENERATORS);
    const sample = gen(rng);
    cases.push({
      name: `fuzz#${i + 1} [${sample.family}] (seed=${opts.seed})`,
      suite: 'fuzz',
      category: sample.family,
      script: sample.script,
      stdin: sample.stdin,
      env: {},
      files: sample.files,
    });
  }

  console.log(`Running GNU bookworm oracle on ${cases.length} generated cases (seed=${opts.seed})...`);
  const oracleData = runDockerOracle(cases);
  const expectedByName = new Map(oracleData.results.map((r) => [r.name, r]));
  const runWasm = opts.noWasm ? null : await createWasmRunner();

  let passed = 0;
  let failed = 0;
  let wasmMatched = 0;
  let wasmChecked = 0;
  const byFamily = new Map();
  const reports = [];

  for (const c of cases) {
    if (opts.verbose) {
      console.log(`--- ${c.name} ---\n${c.script}`);
    }
    const stat = byFamily.get(c.category) || { pass: 0, total: 0, wasmMatch: 0, wasmTotal: 0 };
    stat.total++;

    const expected = expectedByName.get(c.name);
    const req = makeRequest(c);
    const diffs = [];
    let nativeRes = null;
    let wasmEqual = null;

    if (!expected) {
      diffs.push('missing oracle result');
    } else {
      try {
        nativeRes = runNative(req);
        diffs.push(...compareWithOracle(nativeRes, expected));
      } catch (err) {
        diffs.push(`native crash: ${err.message}`);
      }

      if (runWasm) {
        wasmChecked++;
        stat.wasmTotal++;
        try {
          const wasmRes = runWasm(req);
          if (nativeRes && JSON.stringify(wasmRes) === JSON.stringify(nativeRes)) {
            wasmEqual = true;
            wasmMatched++;
            stat.wasmMatch++;
          } else {
            wasmEqual = false;
            diffs.push(
              `native !== wasm:\n  native: ${JSON.stringify(nativeRes)}\n  wasm:   ${JSON.stringify(wasmRes)}`,
            );
          }
        } catch (err) {
          wasmEqual = false;
          diffs.push(`wasm crash: ${err.message}`);
        }
      }
    }

    const ok = diffs.length === 0;
    if (ok) {
      passed++;
      stat.pass++;
    } else {
      failed++;
      console.error(`DIFF ${c.name}\n  script: ${JSON.stringify(c.script)}\n  ${diffs.join('\n  ')}`);
    }
    byFamily.set(c.category, stat);
    reports.push({ name: c.name, family: c.category, passed: ok, wasmEqual, diffs });

    if (!ok && opts.stopOnFail) {
      break;
    }
  }

  console.log(`\n=== bloodkit Differential Fuzz Summary (seed=${opts.seed}, count=${reports.length}) ===`);
  console.log('  FAMILY          GNU PARITY     NATIVE == WASM');
  console.log('  --------------  -------------  --------------');
  for (const [fam, st] of [...byFamily.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const gnuCol = `${st.pass}/${st.total}`.padEnd(13);
    const wasmCol = opts.noWasm ? 'skipped' : `${st.wasmMatch}/${st.wasmTotal}`;
    console.log(`  ${fam.padEnd(14)}  ${gnuCol}  ${wasmCol}`);
  }
  console.log(`  TOTAL           ${passed}/${reports.length} passed (${failed} diffs)`);
  if (!opts.noWasm) {
    console.log(`  NATIVE == WASM  ${wasmMatched}/${wasmChecked}`);
  }

  if (opts.jsonReport) {
    const out = {
      seed: opts.seed,
      count: reports.length,
      oracle: oracleData.oracle,
      versions: oracleData.versions,
      summary: { passed, failed, total: reports.length, wasmMatched, wasmChecked },
      cases: reports,
    };
    mkdirSync(dirname(resolve(opts.jsonReport)), { recursive: true });
    writeFileSync(opts.jsonReport, JSON.stringify(out, null, 2) + '\n');
    console.log(`Wrote fuzz report -> ${opts.jsonReport}`);
  }

  const wasmMismatches = wasmChecked - wasmMatched;
  if (!opts.allowDiffs && (failed > 0 || wasmMismatches > 0)) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
