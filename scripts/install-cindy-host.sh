#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

fail() { printf '安装器：%s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'HELP'
在 Ubuntu 24.04 x86_64 / ARM64 上用当前普通用户安装 Cindy Host 中国版。
  bash install-cindy-host.sh [--port 3456] [--local-port 3456]
  bash install-cindy-host.sh --pair [--local-port 3456]
  bash install-cindy-host.sh --login [--local-port 3456]
首次从固定版本源码构建。需要 systemd、sudo、网络和足够的编译空间。
只查找已有的 codex 和 claude。可在执行前用 CINDY_HOST_CODEX_BIN、
CINDY_HOST_CLAUDE_BIN 指定绝对路径。不会安装 AI CLI 或执行账号登录。
--login 由你单独触发微信登录。--pair 仅重新生成有效期 60 秒的一次性链接。
--local-port 用于 SSH 隧道在浏览器所在电脑上的端口。Host 仅监听 127.0.0.1。
HELP
}

mode=install
port=
local_port=
while (($#)); do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --pair|--login|--serve)
      [[ $mode == install ]] || fail '只能选择一个操作'
      mode=${1#--} ;;
    --port|--local-port)
      if [[ ! ${2:-} =~ ^[1-9][0-9]{0,4}$ ]] || (( $2 < 1024 || $2 > 65535 )); then fail '端口应为 1024 到 65535 的整数'; fi
      if [[ $1 == --port ]]; then port=$2; else local_port=$2; fi
      shift ;;
    *) fail '未知选项，请查看 --help' ;;
  esac
  shift
done
[[ $(uname -s) == Linux && -d /run/systemd/system ]] || fail '请在使用 systemd 的 Ubuntu 内执行'
((EUID != 0)) || fail '请用平时运行 AI CLI 的普通用户执行，安装依赖时会自动调用 sudo'
[[ $mode == install || -z $port ]] || fail '只有安装时才能指定 --port'
base="$HOME/.local/share/cindy-host-cn"
unit=cindy-host-cn.service
unit_file="$HOME/.config/systemd/user/$unit"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$UID}"
run="$XDG_RUNTIME_DIR/cindy-host-cn"
profile="$base/profile"
manager="$base/manage"

load_config() {
  [[ -f $base/settings ]] || fail '当前用户尚未安装，请先不带参数运行安装脚本'
  source "$base/settings"
  export CINDY_HOST_REGION=cn CINDY_HOST_DATA_DIR="$profile" CINDY_HOST_REMEMBER_BROWSER=1
  export CINDY_HOST_WEB_DEVICE_CONTROL=1 CINDY_HOST_REMOTE_TERMINAL=1
  if [[ -z ${CINDY_HOST_CODEX_BIN:-} && -z ${CINDY_HOST_CLAUDE_BIN:-} ]]; then
    export CINDY_HOST_OPTIONAL_AGENTS=1
  fi
  export PATH
}

serve() {
  load_config
  [[ -d $run && -n ${DBUS_SESSION_BUS_ADDRESS:-} ]] || fail '请用 systemctl --user 启动服务'
  export GNOME_KEYRING_CONTROL="$run/keyring"
  mkdir -p "$GNOME_KEYRING_CONTROL"
  XDG_DATA_HOME="$base/vault" gnome-keyring-daemon --unlock --components=secrets --control-directory="$GNOME_KEYRING_CONTROL" <"$base/unlock" >/dev/null
  XDG_DATA_HOME="$base/vault" gnome-keyring-daemon --start --components=secrets --control-directory="$GNOME_KEYRING_CONTROL" >/dev/null
  local attrs=(application Cindy xdg:schema chrome_libsecret_os_crypt_password_v2)
  if ! timeout 10 secret-tool lookup "${attrs[@]}" >/dev/null; then
    [[ ! -e $base/initialized && ! -e $profile/host-api-token ]] || fail '无法解锁已有密钥环，已保留原数据'
    openssl rand -base64 32 | tr -d '\n' | timeout 10 secret-tool store --label='Cindy Host CN' "${attrs[@]}"
  fi
  timeout 10 secret-tool lookup "${attrs[@]}" >/dev/null
  touch "$base/initialized"
  printf '%s\n' "$DBUS_SESSION_BUS_ADDRESS" >"$run/bus"
  exec "$base/current/cindy-host" serve
}

host_request() {
  python3 - "$profile" "$CINDY_HOST_PORT" "$1" <<'PY'
import http.client, json, pathlib, re, sys, time
root = pathlib.Path(sys.argv[1])
port, action = int(sys.argv[2]), sys.argv[3]
def request(method, path, token):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=6)
    try:
        c.request(method, path, headers={"Authorization": "Bearer " + token})
        r = c.getresponse()
        if r.status != 200:
            raise RuntimeError(f"HTTP {r.status}")
        return json.loads(r.read())
    finally:
        c.close()

deadline = time.monotonic() + (90 if action == "ready" else 45)
while True:
    try:
        ep = json.loads((root / "host-endpoint.json").read_text())
        if ep["baseUrl"] != f"http://127.0.0.1:{port}":
            raise ValueError()
        pid = int(ep["pid"])
        if pid <= 1 or not (root.parent / "current/bin/node").samefile(f"/proc/{pid}/exe"):
            raise ValueError()
        token = (root / "host-api-token").read_text().strip()
        state = request("GET", "/health", token)
        if state["instanceId"] != ep["instanceId"] or state["region"] != "cn":
            raise ValueError()
        runtime = state["runtime"]["state"]
        if runtime in ("blocked", "error"):
            sys.exit("Host 未能加载账号，请检查服务日志。")
        if action == "ready" and (runtime != "ready" or not state["account"]["authenticated"]):
            raise ValueError()
        break
    except (OSError, KeyError, ValueError, RuntimeError, http.client.HTTPException):
        if time.monotonic() >= deadline:
            sys.exit("等待 Cindy Host 就绪超时，请检查 systemctl --user status cindy-host-cn。")
        time.sleep(1)
if action == "pair":
    try:
        code = request("POST", "/web/pair", token)["code"]
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", code):
            raise ValueError()
    except (OSError, KeyError, ValueError, TypeError, RuntimeError, http.client.HTTPException):
        sys.exit("生成链接失败，请稍后用 --pair 重试。")
    print(code)
PY
}

print_pair() {
  local link_port=${local_port:-$CINDY_HOST_PORT} code
  printf '远程服务器请先在本机另开终端建立 SSH 隧道，按实际情况替换服务器地址。\n' >&2
  printf 'ssh -NT -L 127.0.0.1:%s:127.0.0.1:%s %s@服务器地址\n' "$link_port" "$CINDY_HOST_PORT" "$(id -un)" >&2
  printf '链接只可使用一次，60 秒后过期，请勿转发。重新获取请运行\n  %q --pair --local-port %s\n' "$manager" "$link_port" >&2
  code=$(host_request pair)
  printf 'http://localhost:%s/connect#pair=%s\n' "$link_port" "$code"
}

if [[ $mode == serve ]]; then serve; fi
if [[ $mode == pair || $mode == login ]]; then
  load_config
  systemctl --user is-active --quiet "$unit" || fail "服务尚未启动，请运行 systemctl --user start $unit"
  if [[ $mode == login ]]; then
    host_request health
    DBUS_SESSION_BUS_ADDRESS=$(cat "$run/bus") "$base/current/cindy-host" login --region=cn --method=wechat --no-open >&2
    systemctl --user restart "$unit"
    host_request ready
  fi
  print_pair
  exit 0
fi
rev=4a105dd38830b05a8d29020b57f0ed11f5c0040d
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
install_dependencies() {
  local packages=(ca-certificates curl xz-utils git build-essential python3 unzip ripgrep dbus-user-session dbus-daemon gnome-keyring libsecret-tools openssl
    libnss3 libasound2t64 libgbm1 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcups2t64 libxkbcommon0 libxcomposite1
    libxdamage1 libxfixes3 libxrandr2 libpango-1.0-0 libcairo2 libxshmfence1 fonts-noto-cjk)
  if ! dpkg-query -W -f='${db:Status-Status}\n' "${packages[@]}" 2>/dev/null | awk '$0 != "installed" {bad=1} END{exit bad}'; then
    echo '正在安装 Ubuntu 依赖，需要 sudo 权限。'
    sudo apt-get -o Acquire::Retries=3 update
    sudo env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 -y --no-install-recommends install "${packages[@]}"
  fi
}

download() {
  local url=$1 file=$2 digest=$3 algo=${4:-sha256sum}
  curl --disable --proto '=https' --proto-redir '=https' -fsSL --retry 3 --connect-timeout 25 -o "$file" "$url"
  printf '%s  %s\n' "$digest" "$file" | "$algo" -c -
}

build_host() (
  set -euo pipefail
  cd "$stage"
  mkdir src node pnpm
  echo "正在构建 Cindy Host 中国版 linux-$arch，首次安装需要下载源码和编译依赖。"
  download "https://codeload.github.com/yinshuai0324/cindy/tar.gz/$rev" source.tgz f772ec50b3f1c8caef00343b029b64d8fb983b08d0b7d6ee8b76448a33d7a763
  tar -xzf source.tgz -C src --strip-components=1
  download "https://nodejs.org/dist/v22.22.3/node-v22.22.3-linux-$arch.tar.xz" node.tar.xz "$node_sha"
  tar -xJf node.tar.xz -C node --strip-components=1
  export PATH="$stage/node/bin:$PATH" GOMAXPROCS=4
  download https://registry.npmjs.org/pnpm/-/pnpm-11.28.9.tgz pnpm.tgz 35421cea2720eca3f5ad722b67e8ef18f4d3cd4745ed2fcfeb0dc288d4e9437fad3870d91ee6e83f268f0f6f7e0f62723317b19617bb45ee4333172ef51159f8 sha512sum
  tar -xzf pnpm.tgz -C pnpm --strip-components=1
  cd src
  local vec="apps/desktop/native/sqlite-vec/linux-$arch/vec0.so"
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
execFileSync(process.execPath, ['../../node_modules/vite/bin/vite.js','build','--config','vite.renderer.config.ts'],
  {cwd:'apps/desktop', env, stdio:'inherit'});
JS
  cd apps/host
  NODE_ENV=production node scripts/build.mjs --region cn --harnesses ripgrep-bin --output "$stage/release"
)

select_cli() {
  local name=$1 setting=$2 binary
  binary=${!setting:-$(type -P "$name" || :)}
  if [[ -z $binary ]]; then
    printf '没有找到 %s，跳过。\n' "$name" >&2
    return
  fi
  [[ $binary == /* && -f $binary && -x $binary ]] || fail "$setting 必须指向可执行文件的绝对路径"
  printf '复用 %s\n' "$binary" >&2
  printf 'export %s=%q\n' "$setting" "$binary"
}

write_settings() {
  local dir clean=
  local -a dirs
  IFS=: read -r -a dirs <<<"$PATH"
  for dir in "${dirs[@]}" /usr/local/bin /usr/bin /bin; do
    [[ $dir == /* && -d $dir ]] || continue
    clean="${clean:+$clean:}$dir"
  done
  printf 'export CINDY_HOST_PORT=%s\nexport PATH=%q\n' "$port" "$clean"
  select_cli codex CINDY_HOST_CODEX_BIN
  select_cli claude CINDY_HOST_CLAUDE_BIN
}

check_release() (
  cd "$1"
  [[ -x cindy-host && -x bin/node ]] || fail 'Host 安装包不完整'
  bin/node <<'JS'
const fs = require('node:fs'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const m = require('./release.json');
assert.equal(m.region, 'cn');
assert.equal(m.arch, process.arch);
assert.equal(m.platform, 'linux');
assert.deepEqual(m.harnesses, ['ripgrep-bin']);
for (const [file, digest] of Object.entries(require('./SHA256SUMS.json'))) {
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), digest, file);
}
const db = new (require('better-sqlite3'))(':memory:');
db.loadExtension('./resources/native/vec0.so');
db.close();
require('node-pty');
require('sharp');
JS
)

install_service() {
  [[ -f $0 ]] || fail '请先把脚本下载为文件，再用 bash 执行'
  . /etc/os-release
  [[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || fail '此脚本的依赖适配 Ubuntu 24.04'
  mkdir -p "$base/releases" "$profile" "$base/vault" "$HOME/projects" "$(dirname "$unit_file")"
  exec 9>"$base/install.lock"
  flock -n 9 || fail '当前用户已有一个安装进程'
  stage=$(mktemp -d "$base/.build.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  if [[ -f $unit_file ]] && ! grep -Fq 'cindy-host-cn/manage" --serve' "$unit_file"; then
    fail "发现非本安装器管理的服务 $unit_file"
  fi
  local previous='' target="$base/releases/$rev-$arch"
  if [[ -f $base/settings ]]; then previous=$(sed -n 's/^export CINDY_HOST_PORT=//p' "$base/settings"); fi
  port=${port:-${previous:-3456}}
  if [[ ! $port =~ ^[1-9][0-9]{0,4}$ ]] || ((port < 1024 || port > 65535)); then fail '已有的服务端口配置不正确'; fi
  write_settings > "$stage/settings"
  install_dependencies
  if [[ $(loginctl show-user "$UID" -p Linger --value) != yes ]]; then
    sudo loginctl enable-linger "$(id -un)"
  fi
  systemctl --user show-environment >/dev/null || fail '用户服务不可用，请重新登录 Ubuntu 后重试'
  if [[ $port != "$previous" ]] || ! systemctl --user is-active --quiet "$unit"; then
    python3 - "$port" <<'PY'
import socket, sys
with socket.socket() as s:
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        s.bind(("127.0.0.1", int(sys.argv[1])))
    except OSError:
        sys.exit("此端口已占用，请用 --port 指定其他端口。")
PY
  fi
  if [[ ! -d $target ]]; then
    build_host
    check_release "$stage/release"
    mv -T "$stage/release" "$target"
  else
    check_release "$target"
  fi
  if [[ ! -s $base/unlock ]]; then
    [[ ! -e $base/initialized && ! -e $profile/host-api-token && ! -e $base/vault/keyrings/login.keyring ]] || fail '缺少原密钥环解锁文件，已保留原数据'
    openssl rand -hex 32 | tr -d '\n' > "$stage/unlock"
    mv -T "$stage/unlock" "$base/unlock"
  fi
  install -m 700 "$0" "$stage/manage"
  cat > "$stage/unit" <<'UNIT'
[Unit]
Description=Cindy Host CN
After=network.target

[Service]
Type=simple
WorkingDirectory=%h/projects
RuntimeDirectory=cindy-host-cn
RuntimeDirectoryMode=0700
ExecStart=/usr/bin/dbus-run-session -- /bin/bash "%h/.local/share/cindy-host-cn/manage" --serve
Restart=on-failure
RestartSec=5
TimeoutStopSec=45
UMask=0077
NoNewPrivileges=yes

[Install]
WantedBy=default.target
UNIT
  if [[ $(readlink "$base/current" || :) == "$target" ]] && cmp -s "$stage/manage" "$manager" && cmp -s "$stage/settings" "$base/settings" && cmp -s "$stage/unit" "$unit_file"; then
    systemctl --user enable --now "$unit"
  else
    ln -s "$target" "$stage/current"
    mv -Tf "$stage/current" "$base/current"
    mv -Tf "$stage/manage" "$manager"
    mv -Tf "$stage/settings" "$base/settings"
    mv -Tf "$stage/unit" "$unit_file"
    systemctl --user daemon-reload
    systemctl --user enable "$unit"
    systemctl --user restart "$unit"
  fi
  load_config
  host_request health
  printf '已安装 Cindy Host 中国版，服务 %s，运行用户 %s。\n' "$unit" "$(id -un)"
  if ! grep -qE '^export CINDY_HOST_(CODEX|CLAUDE)_BIN=' "$base/settings"; then
    echo '未检测到可用的 AI CLI。安装好自己的 CLI 后，重新运行安装脚本即可更新路径。'
  fi
  printf '如需微信登录，请运行 %q --login --local-port %s\n' "$manager" "${local_port:-$port}"
}

install_service >&2
rm -rf -- "$stage"
trap - EXIT
print_pair
