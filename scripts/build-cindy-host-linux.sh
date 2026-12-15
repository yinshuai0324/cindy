#!/usr/bin/env bash
set -euo pipefail

[[ ${GITHUB_ACTIONS:-} == true && $(uname -s) == Linux ]] || exit 1
cd "$GITHUB_WORKSPACE"
source scripts/install-cindy-host.sh

case "$(uname -m)" in
  x86_64)
    arch=x64
    node_sha=2e5d13569282d016861fae7c8f935e741693c269101a5bebcf761a5376d1f99f
    vec_sha=5923730861b86c707cca5602b5f91092f9e52a46706dbc6e269fd4bb9c4498e8 ;;
  aarch64)
    arch=arm64
    node_sha=1c4a9933a5e45bc88f54f70b5f91232c127ec49f1a5989d23fb85824c7adf9b7
    vec_sha=0b84cbd06418ca3040827deddd650539be05be0f657952426b926c8606217437 ;;
  *) echo '仅支持 x86_64 或 ARM64。' >&2; exit 1 ;;
esac

[[ $arch == "$1" && $GITHUB_SHA == "$(git rev-parse HEAD)" ]] || fail '构建架构或提交不匹配'
stage=$(mktemp -d "$RUNNER_TEMP/cindy-host.XXXXXXXX")
export GIT_LFS_SKIP_SMUDGE=1 GIT_TERMINAL_PROMPT=0

download() {
  local url=$1 file=$2 digest=$3 algo=${4:-sha256sum}
  fetch_https "$url" "$file"
  printf '%s  %s\n' "$digest" "$file" | "$algo" -c -
}

build_host() (
  set -euo pipefail
  cd "$stage"
  mkdir node pnpm
  echo "正在构建 Cindy Host 中国版 linux-${arch}。"
  download "https://nodejs.org/dist/v22.22.3/node-v22.22.3-linux-$arch.tar.xz" node.tar.xz "$node_sha"
  tar -xJf node.tar.xz -C node --strip-components=1
  export PATH="$stage/node/bin:$PATH" GOMAXPROCS=4
  download https://registry.npmjs.org/pnpm/-/pnpm-11.28.9.tgz pnpm.tgz 35421cea2720eca3f5ad722b67e8ef18f4d3cd4745ed2fcfeb0dc288d4e9437fad3870d91ee6e83f268f0f6f7e0f62723317b19617bb45ee4333172ef51159f8 sha512sum
  tar -xzf pnpm.tgz -C pnpm --strip-components=1
  cd "$GITHUB_WORKSPACE"
  local vec="apps/desktop/native/sqlite-vec/linux-$arch/vec0.so"
  grep -qx "oid sha256:$vec_sha" "$vec" || fail 'sqlite-vec 版本已变化，请更新构建脚本'
  download "https://media.githubusercontent.com/media/makecindy/cindy/182f493f7b49d06a341d620ea713c101ca934a8f/$vec" "$vec" "$vec_sha"
  sed -i '/^supportedArchitectures:/,/^overrides:/{ /^overrides:/!d; }' pnpm-workspace.yaml
  node "$stage/pnpm/bin/pnpm.mjs" --filter cindy --filter desktop --filter @cindy/host --filter './packages/*' install --frozen-lockfile --ignore-scripts --reporter=append-only
  for optional in node_modules/@anthropic-ai/claude-agent-sdk-*; do
    if [[ -d $optional ]]; then mv "$optional" "$stage/"; fi
  done
  for name in better-sqlite3 node-pty; do
    (cd "node_modules/$name"; node ../node-gyp/bin/node-gyp.js rebuild --nodedir="$stage/node" --jobs=4)
  done
  mkdir -p "apps/ripgrep-bin/linux-$arch"
  cp /usr/bin/rg "apps/ripgrep-bin/linux-$arch/rg"
  export PLAYWRIGHT_BROWSERS_PATH="$stage/pw"
  node node_modules/playwright-core/cli.js install --no-shell chromium
  node --input-type=module <<'JS'
import { execFileSync } from 'node:child_process';
import { desktopClientBuildEnv } from './scripts/shared/client-endpoint-build-env.mjs';
const env = { ...process.env, NODE_ENV: 'production', NODE_OPTIONS: '--max-old-space-size=8192',
  ELECTRON_FORGE_PLATFORM: 'linux', ...desktopClientBuildEnv({allowEnvOverride: false, authRegion: 'cn'}) };
execFileSync(process.execPath, ['../../node_modules/vite/bin/vite.js','build','--config','vite.renderer.config.ts','--logLevel','warn'],
  {cwd:'apps/desktop', env, stdio:'inherit'});
JS
  cd apps/host
  NODE_ENV=production node scripts/build.mjs --region cn --harnesses ripgrep-bin --output "$stage/release"
)

install_dependencies
build_host
install -m 700 scripts/install-cindy-host.sh "$stage/release/.manager"
printf '%s\n' "$GITHUB_SHA" >"$stage/release/REVISION"
mkdir -p "$RUNNER_TEMP/packages"
archive="$RUNNER_TEMP/packages/cindy-host-cn-linux-$arch.tar.gz"
tar --sort=name --owner=0 --group=0 --numeric-owner -C "$stage/release" -czf "$archive" .
mv "$stage/release" "$stage/built"
target="$stage/release"
unpack_release "$archive" "$(sha256sum "$archive" | cut -d' ' -f1)" "$GITHUB_SHA"
probe_release
