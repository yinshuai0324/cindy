import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePosixShell } from '../lib/posix-shell.mjs';

const installer = fileURLToPath(new URL('../install-cindy-host.sh', import.meta.url));

function fetchSource(t, failures, archive = 'valid') {
  const cwd = mkdtempSync(join(tmpdir(), 'cindy-host-source-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', 'origin');
  writeFileSync(join(cwd, 'origin', 'package.json'), '{}');
  git('-C', 'origin', 'add', 'package.json');
  git('-C', 'origin', '-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    'commit', '-qm', 'source', '--no-gpg-sign');
  const rev = git('-C', 'origin', 'rev-parse', 'HEAD');
  git('-C', 'origin', 'archive', '--format=tar.gz', '--prefix=cindy/', '-o', '../source.tgz', rev);
  const bundle = join(cwd, 'source.tgz');
  if (archive === 'truncated') writeFileSync(bundle, readFileSync(bundle).subarray(0, -8));
  const result = spawnSync(resolvePosixShell('bash'), ['-euc', `
    source "$1"
    rev=$2
    remaining=$3
    repo="$PWD/origin"
    sleep() { :; }
    git() {
      if [[ " $* " == *" fetch "* ]]; then
        echo "$*" >>attempts
        if (( remaining > 0 )); then
          remaining=$((remaining - 1))
          echo 'fatal: early EOF' >&2
          return 128
        fi
      fi
      command git "$@"
    }
    curl() {
      printf '%s\\n' "$@" >download
      while [[ $1 != -o ]]; do shift; done
      cp source.tgz "$2"
    }
    fetch_source
  `, 'bash', installer, archive === 'wrong' ? 'a'.repeat(40) : rev, String(failures)],
  { cwd, encoding: 'utf8' });
  const read = name => readFileSync(join(cwd, name), 'utf8').trim();
  return { ...result, rev, read, exists: name => existsSync(join(cwd, name)) };
}

test('a failed Git transfer retries with HTTP/1.1 and checks out the pinned commit', t => {
  const result = fetchSource(t, 1);
  assert.equal(result.status, 0, result.stderr);
  const attempts = result.read('attempts').split('\n');
  assert.equal(attempts.length, 2);
  assert.match(attempts[1], /http.version=HTTP\/1\.1/);
  assert.equal(result.read('src/.git/HEAD'), result.rev);
  assert.equal(result.exists('download'), false);
});

test('repeated Git failures use the same revision from GitHub without a partial checkout', t => {
  const result = fetchSource(t, 2);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.read('download').split('\n').includes(`https://codeload.github.com/yinshuai0324/cindy/tar.gz/${result.rev}`));
  assert.equal(result.read('src/package.json'), '{}');
  assert.equal(result.exists('src/.git'), false);
});

for (const archive of ['wrong', 'truncated']) {
  test(`rejects a ${archive} archive before building`, t => {
    const result = fetchSource(t, 2, archive);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /源码包/);
    assert.equal(result.exists('src/package.json'), false);
  });
}
