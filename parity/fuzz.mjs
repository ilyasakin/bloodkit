#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  compareWithOracle,
  createWasmRunner,
  ensureOracleImage,
  makeRequest,
  nativeBin,
  runDockerOracleAsync,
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
const TR_WORDS = ['İstanbul', 'Sipariş', 'Türkiye', 'Ödeme', 'Işık', 'café', 'naïve', 'şğüöçı'];

function genArithmetic(rng) {
  const a = rng.int(1, 30);
  const b = rng.int(1, 15);
  const c = rng.int(1, 9);
  const op1 = rng.pick(['+', '-', '*']);
  const op2 = rng.pick(['+', '-', '*', '/', '%']);
  const cmp = rng.pick(['<', '<=', '>', '>=', '==', '!=']);
  const shift = rng.int(0, 4);
  const hex = rng.int(1, 255).toString(16);
  const bin = rng.int(1, 31).toString(2);
  const script = [
    `a=${a}; b=${b}; c=${c}`,
    `echo $(( (a ${op1} b) ${op2} c )) $(( a ${cmp} b ? a + 10 : b + 20 )) $(( (a & 15) ^ (b | 3) )) $(( c << ${shift} ))`,
    `echo $(( 16#${hex} + 2#${bin} )) $(( ~a ))`,
    `(( a += b ))`,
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
    `echo "\${#S} \${E:-fallback} \${E-kept} \${UNSET:-def}"`,
    `echo "\${S#*${sep}}|\${S##*${sep}}|\${S%${sep}*}|\${S%%${sep}*}"`,
    `echo "\${S/${ch}/${rep}}|\${S//${ch}/${rep}}|\${S:${off}:${len}}"`,
    `echo "\${S^^}|\${S,,}|\${S^}"`,
  ].join('\n');
  return { family: 'param-exp', files: {}, stdin: '', script };
}

function genControlFlow(rng) {
  const limit = rng.int(3, 7);
  const threshold = rng.int(2, limit);
  const skipAt = rng.int(1, limit);
  const items = Array.from({ length: rng.int(3, 5) }, () => rng.pick(WORDS));
  const matchWord = rng.pick(items);
  const script = [
    `acc=0`,
    `for ((i=1; i<=${limit}; i++)); do`,
    `  if [ "$i" -eq ${skipAt} ]; then continue; fi`,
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

function genArrays(rng) {
  const w1 = rng.pick(WORDS);
  const w2 = rng.pick(WORDS);
  const w3 = rng.pick(WORDS);
  const w4 = rng.pick(WORDS);
  if (rng.bool(0.5)) {
    const script = [
      `arr=("${w1} 1" "${w2}" "${w3}  2")`,
      `arr+=("${w4}")`,
      `arr[1]=UPDATED`,
      `echo "len=\${#arr[@]} idx=\${!arr[@]}"`,
      `for item in "\${arr[@]}"; do printf '<%s>\\n' "$item"; done`,
    ].join('\n');
    return { family: 'arrays', files: {}, stdin: '', script };
  }
  const k1 = rng.pick(WORDS);
  const k2 = rng.pick(WORDS);
  const k3 = rng.pick(WORDS);
  const v1 = rng.int(1, 50);
  const v2 = rng.int(1, 50);
  const v3 = rng.int(1, 50);
  const script = [
    `declare -A m=([${k1}]=${v1} [${k2}]=${v2})`,
    `m[${k3}]=${v3}`,
    `echo "len=\${#m[@]}"`,
    `for k in $(printf '%s\\n' "\${!m[@]}" | sort); do`,
    `  echo "$k=\${m[$k]}"`,
    `done`,
  ].join('\n');
  return { family: 'arrays', files: {}, stdin: '', script };
}

function genRedirsHeredocs(rng) {
  const w1 = rng.pick(WORDS);
  const w2 = rng.pick(WORDS);
  const num = rng.int(10, 99);
  const variant = rng.int(0, 2);
  let script;
  if (variant === 0) {
    script = [
      `V="${w1}_${num}"`,
      `cat <<EOF > doc.txt`,
      `val=$V`,
      `sum=$(( ${num} + 5 ))`,
      `EOF`,
      `cat <<'EOF' >> doc.txt`,
      `literal $V $((1+1))`,
      `EOF`,
      `cat doc.txt`,
    ].join('\n');
  } else if (variant === 1) {
    script = [
      `{ echo "out:${w1}"; echo "err:${w2}" >&2; } > both.txt 2>&1`,
      `cat both.txt`,
      `wc -w <<< "${w1} ${w2} ${num}"`,
    ].join('\n');
  } else {
    script = [
      `cat <<-EOF | grep -n '${w1}'`,
      `\t${w1} ${num}`,
      `\t\t${w2} 0`,
      `\t${w1} end`,
      `\tEOF`,
    ].join('\n');
  }
  return { family: 'redirs-heredocs', files: {}, stdin: '', script };
}

function genGrepSed(rng) {
  const lineCount = rng.int(6, 12);
  const lines = [];
  for (let i = 0; i < lineCount; i++) {
    lines.push(`${rng.pick(TAGS)} ${rng.pick(WORDS)}-${rng.int(1, 30)} ${rng.pick(WORDS)}`);
  }
  const content = lines.join('\n') + '\n';
  const targetTag = rng.pick(TAGS);
  const from = rng.pick(['a', 'e', 'o']);
  const to = rng.pick(['A', 'E', 'O']);
  const variant = rng.int(0, 2);
  let script;
  if (variant === 0) {
    const flag = rng.pick(['-n', '-v', '-i', '-c']);
    script = `grep ${flag} ${targetTag} log.txt | sed 's/${from}/${to}/g'\necho "rc=$?"`;
  } else if (variant === 1) {
    script = `grep -E '(${targetTag}|INFO)' log.txt | sed -E 's/^([A-Z]+) ([a-z]+)-([0-9]+).*/\\2:\\3:\\1/' | sort`;
  } else {
    const start = rng.int(1, 3);
    const end = start + rng.int(2, 4);
    script = `sed -n '${start},${end}p' log.txt | sed -e '/${targetTag}/d' -e 'y/aeo/AEO/'`;
  }
  return { family: 'grep-sed', files: { 'log.txt': content }, stdin: '', script };
}

function genAwk(rng) {
  const rows = [];
  const depts = ['eng', 'ops', 'sales', 'sec'];
  const n = rng.int(5, 9);
  for (let i = 0; i < n; i++) {
    rows.push(`${rng.pick(WORDS)},${rng.pick(depts)},${rng.int(10, 99)}`);
  }
  const minVal = rng.int(20, 60);
  const variant = rng.int(0, 3);
  let script;
  if (variant === 0) {
    script = `awk -F, -v m=${minVal} 'BEGIN{s=0;c=0} $3>=m {s+=$3; c++; print NR ":" $1 ":" $3} END{print "total=" s " count=" c}' rows.csv`;
  } else if (variant === 1) {
    script = `awk -F, '{ cnt[$2] += $3 } END { for (k in cnt) print k "=" cnt[k] }' rows.csv | sort`;
  } else if (variant === 2) {
    script = `awk -F, '{ printf "%-8s %03d %d\\n", tolower($1), $3, length($1) }' rows.csv`;
  } else {
    script = `awk -F, '{ s=$1; gsub(/[ae]/, "_", s); print s, ($3 >= ${minVal} ? "HI" : "LO") }' rows.csv`;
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
  const doc = JSON.stringify({ items, meta: { count, note: null } }) + '\n';
  const minScore = rng.int(10, 50);
  const filters = [
    `jq -c '[.items[] | select(.active and .score >= ${minScore}) | .name]' doc.json`,
    `jq -c '.items | sort_by(.score, .id) | map({name, score})' doc.json`,
    `jq -c '{total: (.items | length), keys: (.meta | keys), active: ([.items[] | select(.active)] | length), note: (.meta.note // "none")}' doc.json`,
    `jq -r '.items[] | select(.score >= ${minScore}) | "\\(.id):\\(.name)"' doc.json`,
    `jq -c 'reduce .items[] as $x (0; . + $x.score)' doc.json`,
  ];
  return { family: 'jq', files: { 'doc.json': doc }, stdin: '', script: rng.pick(filters) };
}

function genTextChains(rng) {
  const lineCount = rng.int(6, 12);
  const lines = [];
  for (let i = 0; i < lineCount; i++) {
    lines.push(`${rng.pick(TAGS)}:${rng.pick(WORDS)}:${rng.pick(WORDS)}:${rng.int(1, 50)}`);
  }
  const content = lines.join('\n') + '\n';
  const stages = ['cat data.txt'];
  if (rng.bool(0.7)) {
    const f = rng.pick(['1,2', '2,3', '2', '1,4']);
    stages.push(`cut -d: -f${f}`);
  }
  if (rng.bool(0.6)) {
    stages.push(rng.pick(["tr 'a-z' 'A-Z'", "tr ':' '-'", "tr -s 'a'"]));
  }
  stages.push(rng.pick(['sort', 'sort -r', 'sort -u']));
  if (rng.bool(0.7)) {
    stages.push(
      rng.pick([
        'uniq -c',
        'uniq -d',
        `head -n ${rng.int(2, 5)}`,
        `tail -n +${rng.int(2, 4)}`,
        'wc -l',
        'paste -s -d,',
      ]),
    );
  }
  const script = `${stages.join(' | ')}\necho "rc=$?"`;
  return { family: 'text-chains', files: { 'data.txt': content }, stdin: '', script };
}

function genFindXargsVfs(rng) {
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
    `find ${dir} -type f | sort | xargs -n 1 basename`,
    `cat ${dir}/sub/${f2}`,
  ].join('\n');
  return { family: 'find-xargs-vfs', files: {}, stdin: '', script };
}

function genCrlfUnicodeQuote(rng) {
  const tr1 = rng.pick(TR_WORDS);
  const tr2 = rng.pick(TR_WORDS);
  const w1 = rng.pick(WORDS);
  const w2 = rng.pick(WORDS);
  const variant = rng.int(0, 2);
  if (variant === 0) {
    const crlf = `\ufeffline1 ${w1}\r\nline2 ${tr1}\r\nline3 ${w2}\r\n`;
    const script = [
      `sed -i 's/${w1}/${tr2}/g' win.txt`,
      `wc -l win.txt`,
      `tr -d '\\r' < win.txt > unix.txt`,
      `grep -c '${tr2}' unix.txt`,
    ].join('\n');
    return { family: 'crlf-unicode-quote', files: { 'win.txt': crlf }, stdin: '', script };
  }
  if (variant === 1) {
    const content = `${tr1}\n${tr2}\n${w1}\n${w2}\n`;
    const script = [
      `sort utf8.txt`,
      `grep -n '${tr1}' utf8.txt`,
      `sed 's/${tr1}/${w1}/g' utf8.txt | wc -l`,
    ].join('\n');
    return { family: 'crlf-unicode-quote', files: { 'utf8.txt': content }, stdin: '', script };
  }
  const script = [
    `dump() {`,
    `  echo "argc=$#"`,
    `  for a in "$@"; do printf '[%s]' "$a"; done; echo ''`,
    `}`,
    `x="$(echo "${w1} $(echo "${w2}")")"`,
    `dump '' "$x" '${tr1} ${tr2}' $'a\\tb'`,
  ].join('\n');
  return { family: 'crlf-unicode-quote', files: {}, stdin: '', script };
}

const GENERATORS = [
  { name: 'arithmetic', fn: genArithmetic },
  { name: 'param-exp', fn: genParamExp },
  { name: 'control-flow', fn: genControlFlow },
  { name: 'arrays', fn: genArrays },
  { name: 'redirs-heredocs', fn: genRedirsHeredocs },
  { name: 'grep-sed', fn: genGrepSed },
  { name: 'awk', fn: genAwk },
  { name: 'jq', fn: genJq },
  { name: 'text-chains', fn: genTextChains },
  { name: 'find-xargs-vfs', fn: genFindXargsVfs },
  { name: 'crlf-unicode-quote', fn: genCrlfUnicodeQuote },
];

function parseArgs(argv) {
  const opts = {
    seed: 1,
    count: 50,
    batchSize: 200,
    jobs: 2,
    families: [],
    noWasm: false,
    stopOnFail: false,
    verbose: false,
    quiet: false,
    allowDiffs: false,
    jsonReport: null,
    dumpFailures: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seed') opts.seed = Number.parseInt(argv[++i], 10);
    else if (a.startsWith('--seed=')) opts.seed = Number.parseInt(a.slice('--seed='.length), 10);
    else if (a === '--count') opts.count = Number.parseInt(argv[++i], 10);
    else if (a.startsWith('--count=')) opts.count = Number.parseInt(a.slice('--count='.length), 10);
    else if (a === '--batch-size') opts.batchSize = Number.parseInt(argv[++i], 10);
    else if (a.startsWith('--batch-size=')) opts.batchSize = Number.parseInt(a.slice('--batch-size='.length), 10);
    else if (a === '--jobs' || a === '-j') opts.jobs = Number.parseInt(argv[++i], 10);
    else if (a.startsWith('--jobs=')) opts.jobs = Number.parseInt(a.slice('--jobs='.length), 10);
    else if (a === '--family') opts.families.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    else if (a.startsWith('--family=')) opts.families.push(...a.slice('--family='.length).split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--no-wasm') opts.noWasm = true;
    else if (a === '--stop-on-fail') opts.stopOnFail = true;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '--quiet' || a === '-q') opts.quiet = true;
    else if (a === '--allow-diffs') opts.allowDiffs = true;
    else if (a === '--json-report') opts.jsonReport = argv[++i];
    else if (a.startsWith('--json-report=')) opts.jsonReport = a.slice('--json-report='.length);
    else if (a === '--dump-failures') opts.dumpFailures = argv[++i];
    else if (a.startsWith('--dump-failures=')) opts.dumpFailures = a.slice('--dump-failures='.length);
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!Number.isInteger(opts.seed)) throw new Error('--seed must be an integer');
  if (!Number.isInteger(opts.count) || opts.count <= 0) throw new Error('--count must be a positive integer');
  if (!Number.isInteger(opts.batchSize) || opts.batchSize <= 0) throw new Error('--batch-size must be a positive integer');
  if (!Number.isInteger(opts.jobs) || opts.jobs <= 0) throw new Error('--jobs must be a positive integer');
  return opts;
}

function printUsage() {
  console.log(`Usage: node parity/fuzz.mjs [options]

Options:
  --seed <N>              PRNG seed (default: 1)
  --count <N>             Number of random cases to generate (default: 50)
  --batch-size <N>        Cases per Docker oracle invocation (default: 200)
  --jobs, -j <N>          Parallel Docker oracle batches (default: 2)
  --family <name>         Restrict to family/families (comma-separated or repeated)
  --no-wasm               Skip Wasm execution and Native===Wasm verification
  --stop-on-fail          Stop after the first failing case
  --allow-diffs           Exit 0 even when differential mismatches are found
  --json-report <path>    Write JSON fuzz report to <path>
  --dump-failures <path>  Dump failing cases as a parity/cases-compatible JSON suite
  --quiet, -q             Suppress per-case diff output
  --verbose, -v           Print every generated script
  --help, -h              Show this help message

Families (${GENERATORS.length}):
  ${GENERATORS.map((g) => g.name).join(', ')}`);
}

async function runOracleBatches(cases, batchSize, jobs) {
  const batches = [];
  for (let i = 0; i < cases.length; i += batchSize) {
    batches.push({ index: batches.length, cases: cases.slice(i, i + batchSize) });
  }
  const resultsByBatch = new Array(batches.length);
  let oracleName = 'gnu-bookworm';
  let versions = {};
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < batches.length) {
      const b = batches[nextIdx++];
      const res = await runDockerOracleAsync(b.cases);
      oracleName = res.oracle || oracleName;
      versions = res.versions || versions;
      resultsByBatch[b.index] = res.results;
    }
  }

  const concurrency = Math.min(jobs, batches.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const expectedByName = new Map();
  for (const batchResults of resultsByBatch) {
    for (const r of batchResults) {
      expectedByName.set(r.name, r);
    }
  }
  return { oracle: oracleName, versions, expectedByName, batchCount: batches.length };
}

async function main() {
  const t0 = performance.now();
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

  let activeGenerators = GENERATORS;
  if (opts.families.length > 0) {
    const known = new Set(GENERATORS.map((g) => g.name));
    for (const f of opts.families) {
      if (!known.has(f)) {
        throw new Error(`Unknown family "${f}". Available: ${[...known].join(', ')}`);
      }
    }
    const allowed = new Set(opts.families);
    activeGenerators = GENERATORS.filter((g) => allowed.has(g.name));
  }

  const rng = makeRng(opts.seed);
  const cases = [];
  for (let i = 0; i < opts.count; i++) {
    // Round-robin through families first so small --count covers every family, then random
    const gen = i < activeGenerators.length ? activeGenerators[i] : rng.pick(activeGenerators);
    const sample = gen.fn(rng);
    cases.push({
      id: i + 1,
      name: `fuzz#${i + 1} [${sample.family}] (seed=${opts.seed})`,
      suite: 'fuzz',
      category: sample.family,
      script: sample.script,
      stdin: sample.stdin,
      env: {},
      files: sample.files,
    });
  }

  ensureOracleImage();
  const totalBatches = Math.ceil(cases.length / opts.batchSize);
  const effectiveJobs = opts.stopOnFail ? 1 : opts.jobs;
  console.log(
    `Running GNU bookworm oracle on ${cases.length} generated cases ` +
      `(seed=${opts.seed}, families=${activeGenerators.length}, batchSize=${opts.batchSize}, batches=${totalBatches}, jobs=${effectiveJobs})...`,
  );

  const runWasm = opts.noWasm ? null : await createWasmRunner();
  const tOracleStart = performance.now();

  let oracleName = 'gnu-bookworm';
  let oracleVersions = {};
  let passed = 0;
  let failed = 0;
  let wasmMatched = 0;
  let wasmChecked = 0;
  const byFamily = new Map();
  const reports = [];
  const dumpedFailures = [];
  let stopped = false;

  if (opts.stopOnFail) {
    // Process batch-by-batch so --stop-on-fail exits early without running remaining Docker batches
    for (let bIdx = 0; bIdx < cases.length && !stopped; bIdx += opts.batchSize) {
      const chunk = cases.slice(bIdx, bIdx + opts.batchSize);
      const batchRes = await runDockerOracleAsync(chunk);
      oracleName = batchRes.oracle || oracleName;
      oracleVersions = batchRes.versions || oracleVersions;
      const expectedByName = new Map(batchRes.results.map((r) => [r.name, r]));
      evaluateChunk(chunk, expectedByName);
    }
  } else {
    const oracleData = await runOracleBatches(cases, opts.batchSize, effectiveJobs);
    oracleName = oracleData.oracle;
    oracleVersions = oracleData.versions;
    evaluateChunk(cases, oracleData.expectedByName);
  }

  function evaluateChunk(chunk, expectedByName) {
    for (const c of chunk) {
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
        if (!opts.quiet) {
          console.error(`DIFF ${c.name}\n  script: ${JSON.stringify(c.script)}\n  ${diffs.join('\n  ')}`);
        }
        dumpedFailures.push({
          name: `fuzz-reg: seed=${opts.seed} #${c.id} (${c.category})`,
          category: c.category,
          script: c.script,
          stdin: c.stdin,
          env: c.env,
          files: c.files,
          diffs,
        });
      }
      byFamily.set(c.category, stat);
      reports.push({ name: c.name, family: c.category, passed: ok, wasmEqual, diffs });

      if (!ok && opts.stopOnFail) {
        stopped = true;
        break;
      }
    }
  }

  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
  const oracleAndRunSec = ((performance.now() - tOracleStart) / 1000).toFixed(2);
  const rate = (reports.length / Math.max(0.001, Number(elapsedSec))).toFixed(1);

  console.log(`\n=== bloodkit Differential Fuzz Summary (seed=${opts.seed}, count=${reports.length}) ===`);
  console.log('  FAMILY              GNU PARITY     NATIVE == WASM');
  console.log('  ------------------  -------------  --------------');
  for (const [fam, st] of [...byFamily.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const gnuCol = `${st.pass}/${st.total}`.padEnd(13);
    const wasmCol = opts.noWasm ? 'skipped' : `${st.wasmMatch}/${st.wasmTotal}`;
    console.log(`  ${fam.padEnd(18)}  ${gnuCol}  ${wasmCol}`);
  }
  console.log(`  TOTAL               ${passed}/${reports.length} passed (${failed} diffs)`);
  if (!opts.noWasm) {
    console.log(`  NATIVE == WASM      ${wasmMatched}/${wasmChecked}`);
  }
  console.log(`  TIMING              ${elapsedSec}s total (${oracleAndRunSec}s run, ${rate} cases/s)`);

  if (opts.jsonReport) {
    const out = {
      seed: opts.seed,
      count: reports.length,
      batchSize: opts.batchSize,
      jobs: effectiveJobs,
      elapsedSeconds: Number(elapsedSec),
      oracle: oracleName,
      versions: oracleVersions,
      summary: { passed, failed, total: reports.length, wasmMatched, wasmChecked },
      cases: reports,
    };
    mkdirSync(dirname(resolve(opts.jsonReport)), { recursive: true });
    writeFileSync(opts.jsonReport, JSON.stringify(out, null, 2) + '\n');
    console.log(`Wrote fuzz report -> ${opts.jsonReport}`);
  }

  if (opts.dumpFailures) {
    const dump = {
      suite: 'fuzz-regressions',
      seed: opts.seed,
      totalTested: reports.length,
      files: {},
      cases: dumpedFailures,
    };
    mkdirSync(dirname(resolve(opts.dumpFailures)), { recursive: true });
    writeFileSync(opts.dumpFailures, JSON.stringify(dump, null, 2) + '\n');
    console.log(`Dumped ${dumpedFailures.length} failing case(s) -> ${opts.dumpFailures}`);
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
