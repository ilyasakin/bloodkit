#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const readmePath = join(rootDir, 'README.md');
const runScript = join(__dirname, 'run.mjs');

const START_MARKER = '<!-- PARITY_TABLE_START -->';
const END_MARKER = '<!-- PARITY_TABLE_END -->';

const SUITE_DESCRIPTIONS = {
  core: 'Quoting, variables, lists, pipelines, redirects, core VFS & builtins',
  shell: 'Control flow (`if`/`for`/`while`/`until`/`case`), functions, subshells, `[[ ]]`, `read`, `set`, heredocs',
  expansions: 'Arithmetic `$((...))`, `$(...)`, parameter expansions, arrays, braces, globbing, ANSI-C quoting',
  text: '`grep`, `sed`, `awk`, `jq`, `sort`, `uniq`, `cut`, `tr`, `rev`, `paste`, `nl`, `fold`, `comm`, `diff`',
  vfs: '`find`, `xargs`, `tee`, `seq`, `basename`/`dirname`/`realpath`, `stat`, `ls`, `cat`, `head`/`tail`, `wc`, `base64`, `printf`, `expr`, `tac`',
  'agent-loops': 'End-to-end AI coding-agent workflows (refactor, log analytics, JSON config, ETL, strict CI checks)',
  'coding-agent': 'Real AI coding-agent edit loops: CRLF/BOM preservation, Turkish/UTF-8 text, `sed -i`, `grep`/`find`/`xargs`, `jq`/`awk`, `diff`/`patch` round-trips',
  'v1-features': 'v1.0 additions: virtual symlinks (`ln -s`/`readlink`/`realpath`), `patch`, `declare -A`, `getopts`, `date`, `sha256sum`, `mktemp`',
  'deep-edge': 'Deep GNU Bash & coreutils edge cases: quoting, heredocs, `awk`/`sed`/`jq` corner cases, `grep`/`sort`/`uniq`/`cut`/`tr`/`comm`/`paste`/`printf`',
};

function parseArgs(argv) {
  const opts = {
    report: null,
    readme: readmePath,
    noWasm: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--report') opts.report = argv[++i];
    else if (a.startsWith('--report=')) opts.report = a.slice('--report='.length);
    else if (a === '--readme') opts.readme = argv[++i];
    else if (a.startsWith('--readme=')) opts.readme = a.slice('--readme='.length);
    else if (a === '--no-wasm') opts.noWasm = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function loadReport(opts) {
  if (opts.report) {
    return JSON.parse(readFileSync(opts.report, 'utf8'));
  }
  const tmpReport = join(tmpdir(), `bloodkit-parity-report-${process.pid}.json`);
  const args = [runScript, '--quiet', '--json-report', tmpReport];
  if (opts.noWasm) args.push('--no-wasm');
  const res = spawnSync(process.execPath, args, { encoding: 'utf8' });
  if (!existsSync(tmpReport)) {
    throw new Error(`Failed to generate parity report: ${res.stderr || res.stdout}`);
  }
  try {
    return JSON.parse(readFileSync(tmpReport, 'utf8'));
  } finally {
    try {
      unlinkSync(tmpReport);
    } catch {
      // ignore
    }
  }
}

function pct(pass, total) {
  if (total === 0) return '0.0%';
  return `${((pass / total) * 100).toFixed(1)}%`;
}

function formatTable(report) {
  const preferredOrder = [
    'core',
    'shell',
    'expansions',
    'text',
    'vfs',
    'agent-loops',
    'coding-agent',
    'v1-features',
    'deep-edge',
  ];
  const suites = [...(report.suites || [])].sort((a, b) => {
    const ia = preferredOrder.indexOf(a.name);
    const ib = preferredOrder.indexOf(b.name);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.name.localeCompare(b.name);
  });

  const v = report.versions || {};
  const lines = [];
  lines.push(START_MARKER);
  lines.push('');
  lines.push('| Suite | Coverage | GNU Bookworm Parity | Native == Wasm |');
  lines.push('|---|---|---:|---:|');

  for (const s of suites) {
    const desc = SUITE_DESCRIPTIONS[s.name] || s.name;
    const gnu = `${s.passed}/${s.total} (${pct(s.passed, s.total)})`;
    const wasm = report.wasmChecked
      ? `${s.wasmMatched}/${s.wasmTotal} (${pct(s.wasmMatched, s.wasmTotal)})`
      : 'skipped';
    lines.push(`| \`${s.name}\` | ${desc} | ${gnu} | ${wasm} |`);
  }

  const sum = report.summary;
  const totalGnu = `**${sum.passed}/${sum.total} (${pct(sum.passed, sum.total)})**`;
  const totalWasm = report.wasmChecked
    ? `**${sum.wasmMatched}/${sum.wasmTotal} (${pct(sum.wasmMatched, sum.wasmTotal)})**`
    : '**skipped**';
  lines.push(`| **Total** | **All ${suites.length} differential parity suites** | ${totalGnu} | ${totalWasm} |`);
  lines.push('');

  const versionParts = [
    v.bash ? `Bash (${v.bash.replace(/^GNU bash, version /, '').split(' ')[0]})` : null,
    v.coreutils ? `coreutils (${v.coreutils.replace(/^cat \(GNU coreutils\) /, '')})` : null,
    v.grep ? `grep (${v.grep.replace(/^grep \(GNU grep\) /, '')})` : null,
    v.sed ? `sed (${v.sed.replace(/^sed \(GNU sed\) /, '')})` : null,
    v.awk ? `gawk (${v.awk.replace(/^GNU Awk /, '').split(',')[0]})` : null,
    v.jq ? `${v.jq}` : null,
    v.diff ? `diffutils (${v.diff.replace(/^diff \(GNU diffutils\) /, '')})` : null,
    v.patch ? `patch (${v.patch.replace(/^GNU patch /, '')})` : null,
  ].filter(Boolean);

  if (versionParts.length > 0) {
    lines.push(`_Oracle: Debian bookworm (\`bloodkit-gnu-oracle:bookworm\`) — ${versionParts.join(', ')}._`);
    lines.push('');
  }
  lines.push(END_MARKER);
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node parity/gen-readme-table.mjs [--report <path>] [--readme <path>] [--no-wasm] [--dry-run]`);
    return;
  }

  const report = loadReport(opts);
  const block = formatTable(report);

  if (opts.dryRun) {
    console.log(block);
    return;
  }

  const targetPath = resolve(opts.readme);
  const content = readFileSync(targetPath, 'utf8');
  const startIdx = content.indexOf(START_MARKER);
  const endIdx = content.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Could not find ${START_MARKER} ... ${END_MARKER} markers in ${targetPath}`);
  }

  const updated =
    content.slice(0, startIdx) +
    block +
    content.slice(endIdx + END_MARKER.length);

  writeFileSync(targetPath, updated);
  console.log(
    `Updated parity table in ${targetPath} (${report.summary.passed}/${report.summary.total} GNU parity, ` +
      `${report.summary.wasmMatched}/${report.summary.wasmTotal} Native==Wasm).`,
  );
}

main();
