import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePosixShell } from '../lib/posix-shell.mjs';

const installer = fileURLToPath(new URL('../install-cindy-host.sh', import.meta.url));
const rev = 'a'.repeat(40);
const name = arch => `cindy-host-cn-linux-${arch}.tar.gz`;
const digest = data => createHash('sha256').update(data).digest('hex');

function fixture(t, arch, change = () => {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'cindy-host-release-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'payload'));
  for (const [file, text] of [['REVISION', rev], ['.manager', 'exit 0'], ['cindy-host', 'host']]) {
    writeFileSync(join(cwd, 'payload', file), text);
  }
  execFileSync('tar', ['-czf', 'package.tar.gz', '-C', 'payload', '.'], { cwd });
  const data = readFileSync(join(cwd, 'package.tar.gz'));
  const hash = digest(data);
  const release = {
    tag_name: `host-cn-linux-${rev}`, draft: false, prerelease: true,
    published_at: '2026-12-15T01:00:00Z',
    assets: ['arm64', 'x64'].map(cpu => ({
      name: name(cpu), state: 'uploaded', size: data.length, digest: `sha256:${arch === cpu ? hash : '0'.repeat(64)}`,
    })),
  };
  const releases = [release];
  change(releases);
  writeFileSync(join(cwd, 'list.json'), JSON.stringify(releases));
  const result = spawnSync(resolvePosixShell('bash'), ['-euc', `
    source "$1"
    arch=$2
    base=$PWD
    stage=$PWD
    mkdir releases
    if [[ $OSTYPE == darwin* ]]; then
      mv() { [[ $1 == -T ]] && shift; command mv "$@"; }
    fi
    fetch_https() {
      echo "$1" >>urls
      case "$1" in
        https://api.github.com/repos/yinshuai0324/cindy/releases*) cp list.json "$2" ;;
        https://github.com/yinshuai0324/cindy/releases/download/*) cp package.tar.gz "$2" ;;
        *) exit 42 ;;
      esac
    }
    check_release() { test -f "$1/cindy-host"; }
    latest
    prepare_release
  `, 'bash', installer, arch], { cwd, encoding: 'utf8' });
  return { ...result, urls: readFileSync(join(cwd, 'urls'), 'utf8').trim().split('\n'),
    installed: existsSync(join(cwd, 'releases', `${rev}-${arch}`, '.manager')) };
}

for (const arch of ['arm64', 'x64']) {
  test(`installs the last complete Linux ${arch} release while the next build is pending`, t => {
    const result = fixture(t, arch, releases => {
      const next = { ...releases[0], published_at: '2026-12-16T01:00:00Z', tag_name: `host-cn-linux-${'b'.repeat(40)}` };
      releases.push({ ...next, draft: true }, { ...next, assets: next.assets.slice(0, 1) }, { ...next, tag_name: 'desktop' });
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.installed, true);
    assert.equal(result.urls.length, 2);
    assert.equal(result.urls[1], `https://github.com/yinshuai0324/cindy/releases/download/host-cn-linux-${rev}/${name(arch)}`);
  });
}

test('missing builds stop before downloading any source or package', t => {
  const result = fixture(t, 'x64', releases => releases.pop());
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /GitHub Actions/);
  assert.equal(result.urls.length, 1);
});

test('rejects a corrupted archive before extraction', t => {
  const result = fixture(t, 'arm64', ([release]) => { release.assets[0].digest = `sha256:${'0'.repeat(64)}`; });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SHA-256/);
  assert.equal(result.installed, false);
});

test('rejects a valid archive from the wrong commit', t => {
  const result = fixture(t, 'arm64', ([release]) => { release.tag_name = `host-cn-linux-${'b'.repeat(40)}`; });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /提交号不匹配/);
  assert.equal(result.installed, false);
});

function download(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'cindy-host-resume-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (scenario, body = 'abcdefgh') => {
    const stage = mkdtempSync(join(cwd, '.build.'));
    const result = spawnSync(resolvePosixShell('bash'), ['-euc', `
      source "$1"
      base=$PWD
      stage=$2
      scenario=$3
      data=$4
      release_sha=$5
      release_size=8
      sleep() { :; }
      fetch_https() {
        if [[ $scenario == full && $# == 2 ]]; then printf '%s' "$data" >"$2"; return; fi
        [[ $3 == --continue-at && $4 == - ]] || exit 43
        offset=$(wc -c <"$2")
        printf '%d\\n' "$offset" >> offsets
        if (( offset == 0 )); then printf '%.3s' "$data" >"$2"; return 18; fi
        case $scenario in
          interrupt) return 28 ;;
          full) return 33 ;;
          resume) printf '%s' "$data" | tail -c +$((offset + 1)) >>"$2" ;;
        esac
      }
      fetch_package https://example.invalid/package
    `, 'bash', installer, stage, scenario, body, digest(body)], { cwd, encoding: 'utf8' });
    const file = join(stage, 'host.tar.gz');
    const payload = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    rmSync(stage, { recursive: true, force: true });
    return { ...result, payload, offsets: readFileSync(join(cwd, 'offsets'), 'utf8').trim().split('\n').map(Number) };
  };
  return run;
}

test('curl 18 retries from the last received byte', t => {
  const result = download(t)('resume');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.offsets, [0, 3]);
  assert.equal(result.payload, 'abcdefgh');
});

test('a new installer process resumes after cleanup, without mixing releases', t => {
  const run = download(t);
  const stopped = run('interrupt');
  assert.notEqual(stopped.status, 0);
  assert.equal(stopped.offsets.length, 10);
  assert.match(stopped.stderr, /已保存进度/);
  const newer = run('resume', '12345678');
  assert.deepEqual(newer.offsets.slice(-2), [0, 3]);
  assert.equal(newer.payload, '12345678');
  const result = run('resume');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.offsets.length, 13);
  assert.equal(result.payload, 'abcdefgh');
});

test('a server ignoring Range uses a separate complete download', t => {
  const result = download(t)('full');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /不支持断点续传/);
  assert.equal(result.payload, 'abcdefgh');
});
