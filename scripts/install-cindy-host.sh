#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

fail() { printf 'cindy-host：%s\n' "$*" >&2; exit 1; }

fetch_https() {
  local url=$1 file=$2
  shift 2
  if (($# == 0)); then set -- --retry 3 --retry-all-errors; fi
  curl --disable --proto '=https' --proto-redir '=https' -fSL "$@" \
    --connect-timeout 25 --speed-time 60 --speed-limit 1024 -o "$file" "$url"
}

fetch_package() {
  local url=$1 partial="$base/downloads/$release_sha.part"
  local attempt bytes delay=1 rc
  [[ ! -L $base/downloads ]] || fail '安装包缓存目录不能是符号链接'
  mkdir -p "$base/downloads"
  [[ ! -L $partial && ( ! -e $partial || -f $partial ) ]] || fail '安装包缓存路径异常'
  touch "$partial"
  bytes=$(wc -c <"$partial")
  if (( bytes > release_size )); then
    : >"$partial"
    bytes=0
  fi
  for ((attempt=1; attempt<=10 && bytes<release_size; attempt++)); do
    if (( bytes > 0 )); then
      printf '已完成 %d%%（%d / %d MiB），继续下载剩余部分。\n' \
        "$((100 * bytes / release_size))" "$((bytes / 1048576))" "$((release_size / 1048576))" >&2
    fi
    rc=0
    fetch_https "$url" "$partial" --continue-at - || rc=$?
    if (( rc == 33 && bytes > 0 )); then
      echo '当前网络不支持断点续传，保留已有进度并尝试完整下载。' >&2
      fetch_https "$url" "$stage/host.tar.gz" || fail '下载失败，已保留之前的进度'
      return
    fi
    bytes=$(wc -c <"$partial")
    if (( bytes >= release_size )); then break; fi
    if (( rc == 23 )); then fail '安装包写入失败，请检查可用空间和目录权限'; fi
    if (( attempt < 10 )); then
      printf '下载中断，%d 秒后重试（%d/10）。\n' "$delay" "$((attempt + 1))" >&2
      sleep "$delay"
      if (( delay < 16 )); then delay=$((delay * 2)); fi
    fi
  done
  (( bytes == release_size )) || fail '安装包下载未完成，已保存进度。重新执行同一命令即可继续'
  mv "$partial" "$stage/host.tar.gz"
}

usage() {
  cat <<'HELP'
Cindy Host 中国版 · Ubuntu 24.04 ARM64 / x86_64
首次安装请用运行 AI CLI 的普通用户执行 bash install-cindy-host.sh
管理命令为 cindy-host <命令> [选项]

  install     安装或修复用户服务，并打印一次性配对链接
  update      下载最新通过验证的 Linux 中国版预发布包
  rollback    切回上次成功运行的程序版本，保留当前数据
  version     查看使用中的版本与可回退版本
  status      检查服务、登录状态和可用引擎，支持 --json
  restart     重启服务并检查是否就绪
  pair        生成 60 秒内有效的一次性浏览器链接
  login       在终端发起微信登录，成功后重启并配对
  uninstall   卸载服务及程序版本，保留管理命令、配置、账号、密钥环和项目

install 默认通过私有 IPv4 提供局域网 HTTPS 网页，首次访问请核对终端显示的证书指纹。
install --lan-ip 192.168.1.10 --lan-port 3458 可指定本机地址及端口。install --local-only 关闭局域网。
本机接口仍监听 127.0.0.1，--port 默认 3456。--local-port 指定 SSH 转发端口并打印本机链接。
兼容 --pair、--login 和 --help。Linux 不需要浏览器。
首次安装需联网下载预编译包，并用 sudo 安装运行依赖。复用已有 codex 与 claude，不安装 AI CLI。
下载中断时会自动续传。若退出，重新执行同一命令可继续下载相同的安装包。
可在 install 前设置 CINDY_HOST_CODEX_BIN 和 CINDY_HOST_CLAUDE_BIN 指定绝对路径。
HELP
}

load_config() {
  [[ -f $base/settings ]] || fail '当前用户尚未安装，请先执行 cindy-host install'
  unset CINDY_HOST_OPTIONAL_AGENTS CINDY_HOST_CLAUDE_BIN CINDY_HOST_CODEX_BIN
  source "$base/settings"
  export CINDY_HOST_REGION=cn CINDY_HOST_DATA_DIR="$profile" CINDY_HOST_REMEMBER_BROWSER=1
  export CINDY_HOST_WEB_DEVICE_CONTROL=1 CINDY_HOST_REMOTE_TERMINAL=1
  if [[ -z ${CINDY_HOST_CODEX_BIN:-} && -z ${CINDY_HOST_CLAUDE_BIN:-} ]]; then
    export CINDY_HOST_OPTIONAL_AGENTS=1
  fi
  export PATH
}

configure_lan() {
  unset CINDY_HOST_LAN_DIR CINDY_HOST_LAN_IP CINDY_HOST_LAN_PORT CINDY_HOST_LAN_FORWARDED
  local requested=${lan_ip:-} forwarded=0 address tls
  if [[ -s $base/lan-forward-ip ]]; then
    requested=$(cat "$base/lan-forward-ip")
    forwarded=1
  fi
  [[ ${lan_port:-3458} != 0 ]] || return 0
  address=$(python3 - "$requested" "$forwarded" <<'PY'
import ipaddress, json, subprocess, sys, time
requested, forwarded = sys.argv[1:]
private = [ipaddress.ip_network(net) for net in ("192.168.0.0/16", "10.0.0.0/8", "172.16.0.0/12")]
def allowed(addr):
    return any(ipaddress.IPv4Address(addr) in net for net in private)
def routes(*args):
    return json.loads(subprocess.check_output(["ip", "-j", "-4", *args]))
if requested and not allowed(requested):
    sys.exit("局域网地址必须是私有 IPv4 地址")
if forwarded == "1":
    print(requested)
    sys.exit()
for attempt in range(15):
    default = sorted(routes("route", "show", "default"), key=lambda row: row.get("metric", 0))
    primary = [r.get("dev") for r in default]
    ips = [(nic["ifname"], a["local"]) for nic in routes("addr", "show", "up")
           for a in nic["addr_info"] if a.get("scope") == "global" and allowed(a["local"])]
    if requested:
        if any(ip == requested for _, ip in ips):
            print(requested)
            break
    else:
        candidates = [ip for dev in primary for name, ip in ips if dev == name]
        if candidates:
            print(candidates[0])
            break
        if primary:
            break
    time.sleep(1)
else:
    if requested:
        sys.exit("未找到指定的本机局域网地址")
PY
  )
  [[ -n $address ]] || return 0
  tls="$base/lan-tls/$address"
  mkdir -p "$tls"
  if [[ ! -s $tls/key.pem ]] || ! openssl x509 -in "$tls/cert.pem" -noout -checkend 86400 >/dev/null 2>&1; then
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -sha256 -days 365 \
      -subj "/CN=$address" -addext "subjectAltName=IP:$address" -addext 'basicConstraints=critical,CA:FALSE' \
      -addext 'extendedKeyUsage=serverAuth' -keyout "$tls/key.new" -out "$tls/cert.new"
    mv -f "$tls/key.new" "$tls/key.pem"
    mv -f "$tls/cert.new" "$tls/cert.pem"
  fi
  export CINDY_HOST_LAN_DIR="$tls" CINDY_HOST_LAN_IP="$address"
  export CINDY_HOST_LAN_PORT="${lan_port:-3458}" CINDY_HOST_LAN_FORWARDED="$forwarded"
}


serve() {
  load_config
  configure_lan
  [[ -d $run && -n ${DBUS_SESSION_BUS_ADDRESS:-} ]] || fail '请用 systemctl --user 启动服务'
  if [[ -f $base/system-profile ]]; then
    export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
    for ((i=0;i<30;i++)); do
      if timeout 4 secret-tool lookup application Cindy xdg:schema chrome_libsecret_os_crypt_password_v2 >/dev/null; then
        printf '%s\n' "$DBUS_SESSION_BUS_ADDRESS" >"$run/bus"
        exec "$base/current/cindy-host" serve
      fi
      sleep 1
    done
    fail '原系统密钥环不可用，请检查 cindy-keyring.service'
  fi
  unlock_private_keyring
  exec "$base/current/cindy-host" serve
}

unlock_private_keyring() {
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
}

host_request() {
  python3 - "$profile" "$CINDY_HOST_PORT" "$1" "$base" "${probe_pid:-}" "${local_link:-0}" "${local_port:-${browser_port:-$CINDY_HOST_PORT}}" <<'PY'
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

deadline = time.monotonic() + {"status": 3, "pair": 12, "ready": 90, "probe": 25, "account": 5}.get(action, 45)
previous = None
while True:
    try:
        ep = json.loads((root / "host-endpoint.json").read_text())
        if action == "probe":
            if int(ep["pid"]) != int(sys.argv[5]):
                raise ValueError()
            port = int(ep["baseUrl"].rsplit(":", 1)[-1])
        if ep["baseUrl"] != f"http://127.0.0.1:{port}":
            raise ValueError()
        pid = int(ep["pid"])
        if pid <= 1 or not (pathlib.Path(sys.argv[4]) / "current/bin/node").samefile(f"/proc/{pid}/exe"):
            raise ValueError()
        token = (root / "host-api-token").read_text().strip()
        state = request("GET", "/health", token)
        if state["instanceId"] != ep["instanceId"] or state["region"] != "cn":
            raise ValueError()
        runtime = state["runtime"]["state"]
        if runtime in ("blocked", "error"):
            sys.exit("Host 未能加载账号，请检查服务日志。")
        signed_in = state["account"].get("authenticated") is True
        if action == "ready" and not signed_in:
            raise ValueError()
        if runtime != "ready" and not (runtime == "uninitialized" and not signed_in and state["runtime"].get("detail") == "no signed-in session"):
            raise ValueError()
        if action in ("health", "ready", "probe") and previous != ep["instanceId"]:
            previous = ep["instanceId"]
            time.sleep(1)
            continue
        break
    except (OSError, KeyError, ValueError, RuntimeError, http.client.HTTPException):
        if time.monotonic() >= deadline:
            if action == "probe":
                sys.exit("新版本试运行超时，原服务未改动。")
            sys.exit("等待 Cindy Host 就绪超时，请检查 systemctl --user status cindy-host-cn。")
        time.sleep(1)
lan = state.get("lan")
if action == "status":
    if lan:
        print("局域网地址 ", lan["origin"] + "/")
        print("证书 SHA-256 ", lan["fingerprint"])
    print("服务运行中，已登录" if signed_in else "服务运行中，尚未登录")
    print("可用引擎", ", ".join(k for k, ok in state["harness"].items() if ok) or "无")
elif action == "account":
    print("ready" if signed_in else "health")
elif action == "pair":
    try:
        code = request("POST", "/web/pair", token)["code"]
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", code):
            raise ValueError()
    except (OSError, KeyError, ValueError, TypeError, RuntimeError, http.client.HTTPException):
        sys.exit("生成链接失败，请稍后用 cindy-host pair 重试。")
    if lan and sys.argv[6] == "0":
        origin = lan["origin"]
        print("局域网 HTTPS 使用自签名证书，首次访问请核对 SHA-256 指纹。", file=sys.stderr)
        print(lan["fingerprint"], file=sys.stderr)
    else:
        origin = f"http://localhost:{sys.argv[7]}"
        if not lan and sys.argv[6] == "0":
            print("没有启用局域网入口，以下链接仅适用于本机或 SSH 端口转发。", file=sys.stderr)
    print("链接仅可使用一次，60 秒后过期。重新生成请运行 cindy-host pair。", file=sys.stderr)
    print(f"{origin}/connect#pair={code}")
PY
}

install_dependencies() {
  local packages=(iproute2 ca-certificates curl git python3 unzip ripgrep dbus-user-session dbus-daemon gnome-keyring libsecret-tools openssl
    libnss3 libasound2t64 libgbm1 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcups2t64 libxkbcommon0 libxcomposite1
    libxdamage1 libxfixes3 libxrandr2 libpango-1.0-0 libcairo2 libxshmfence1 fonts-noto-cjk)
  if ! dpkg-query -W -f='${db:Status-Status}\n' "${packages[@]}" 2>/dev/null | awk '$0 != "installed" {bad=1} END{exit bad}'; then
    echo '正在安装 Ubuntu 依赖，需要 sudo 权限。'
    sudo apt-get -o Acquire::Retries=3 update
    sudo env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 -y --no-install-recommends install "${packages[@]}"
  fi
}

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
  for dir in "$HOME/.local/bin" "${dirs[@]}" /usr/local/bin /usr/bin /bin; do
    [[ $dir == /* && -d $dir && :$clean: != *":$dir:"* ]] || continue
    clean="${clean:+$clean:}$dir"
  done
  printf 'lan_port=%s\nlan_ip=%q\n' "$selected_lan_port" "$selected_lan_ip"
  printf 'browser_port=%s\n' "${local_port:-$port}"
  printf 'export CINDY_HOST_PORT=%s\nexport PATH=%q\n' "$port" "$clean"
  select_cli codex CINDY_HOST_CODEX_BIN
  select_cli claude CINDY_HOST_CLAUDE_BIN
}

check_release() (
  cd "$1"
  [[ -x cindy-host && -x bin/node ]] || fail 'Host 安装包不完整'
  bin/node - "$arch" <<'JS'
const fs = require('node:fs'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const m = require('./release.json');
assert.equal(m.region, 'cn');
assert.equal(m.arch, process.arch);
assert.equal(m.arch, process.argv[2]);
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

version_path() {
  local link="$base/$1" dir
  [[ -L $link ]] || return 1
  dir=$(readlink "$link")
  [[ ${dir%/*} == "$base/releases" && ${dir##*/} =~ ^[0-9a-f]{40}-(x64|arm64)$ && -d $dir && ! -L $dir ]] || fail "无效的版本目录 $link"
  printf '%s\n' "$dir"
}

versions() {
  local key label dir
  for key in current previous; do
    label=当前
    if [[ $key == previous ]]; then label=回退; fi
    if [[ -L $base/$key ]]; then
      dir=$(version_path "$key")
      printf '%s版本  %s\n' "$label" "${dir##*/}"
    else
      printf '%s版本  无\n' "$label"
    fi
  done
  printf '更新来源  yinshuai0324/cindy · Linux 中国版预发布包\n'
}

require_install() {
  [[ -L $base/current && -f $unit_file ]] || fail '请先运行 cindy-host install'
  version_path current >/dev/null
  load_config
}

latest() {
  local selected
  fetch_https 'https://api.github.com/repos/yinshuai0324/cindy/releases?per_page=100' "$stage/releases.json" \
    || fail '无法查询 GitHub Releases，请检查网络或稍后重试。原服务未改动'
  selected=$(python3 - "$stage/releases.json" "$arch" <<'PY'
import json, re, sys
with open(sys.argv[1]) as file:
    releases = json.load(file)
for release in sorted(releases, key=lambda r: r.get("published_at") or "", reverse=True):
    tag = re.fullmatch(r"host-cn-linux-([0-9a-f]{40})", release["tag_name"])
    if not tag or release["draft"] or not release["prerelease"] or not release.get("published_at"):
        continue
    assets = {a["name"]: a for a in release["assets"] if a["state"] == "uploaded"}
    packages = {arch: assets.get(f"cindy-host-cn-linux-{arch}.tar.gz", {}) for arch in ("arm64", "x64")}
    if all(re.fullmatch(r"sha256:[0-9a-f]{64}", a.get("digest") or "")
           and type(a.get("size")) is int and 0 < a["size"] <= 2**31 for a in packages.values()):
        selected = packages[sys.argv[2]]
        print(tag[1], selected["digest"][7:], selected["size"])
        break
else:
    sys.exit("还没有可用的 Linux 双架构安装包，请等待 GitHub Actions 构建成功后重试。")
PY
  ) || fail '未能获取有效的预发布包，原服务未改动'
  read -r rev release_sha release_size <<<"$selected"
  target="$base/releases/$rev-$arch"
}

unpack_release() {
  local archive=$1 digest=$2 revision=$3
  printf '%s  %s\n' "$digest" "$archive" | sha256sum -c - || fail '安装包 SHA-256 校验失败'
  mkdir "$stage/release"
  tar -xzf "$archive" --no-same-owner --no-same-permissions -C "$stage/release"
  [[ $(cat "$stage/release/REVISION") == "$revision" ]] || fail '安装包提交号不匹配'
  bash -n "$stage/release/.manager"
  check_release "$stage/release"
}

probe_host() {
  set -euo pipefail
  umask 077
  base=$HOME
  profile="$base/profile"
  run="$base/run"
  export XDG_RUNTIME_DIR="$run" CINDY_HOST_PORT=0 CINDY_HOST_REGION=cn CINDY_HOST_DATA_DIR="$profile" CINDY_HOST_OPTIONAL_AGENTS=1
  cd "$base"
  mkdir profile vault run
  ln -s "$1" current
  openssl rand -hex 32 | tr -d '\n' >unlock
  unlock_private_keyring
  "$base/current/cindy-host" serve >/dev/null 2>&1 &
  probe_pid=$!
  trap 'kill "$probe_pid" 2>/dev/null || true; wait "$probe_pid" || true' EXIT
  host_request probe
}

probe_release() {
  echo '正在用临时账号目录和独立密钥环试运行新版本。' >&2
  mkdir "$stage/probe"
  local script
  script=$(declare -f fail unlock_private_keyring host_request probe_host)
  script+=$'\n''probe_host "$1"'
  env -i HOME="$stage/probe" PATH=/usr/bin:/bin LANG=C.UTF-8 dbus-run-session -- /bin/bash -c "$script" bash "$target"
}

prepare_release() {
  if [[ ! -d $target ]]; then
    echo "正在下载 Cindy Host 中国版 linux-$arch 预编译包 ${rev:0:8}。"
    fetch_package "https://github.com/yinshuai0324/cindy/releases/download/host-cn-linux-$rev/cindy-host-cn-linux-$arch.tar.gz"
    unpack_release "$stage/host.tar.gz" "$release_sha" "$rev"
    mv -T "$stage/release" "$target"
    if [[ -f $base/downloads/$release_sha.part ]]; then unlink "$base/downloads/$release_sha.part"; fi
  else
    [[ ! -L $target ]] || fail '版本目录不能是符号链接'
    check_release "$target"
  fi
}

link_to() {
  ln -s "$1" "$stage/new-link"
  mv -Tf "$stage/new-link" "$2"
}

ensure_command() {
  mkdir -p "$HOME/.local/bin"
  if [[ -L $command_file && $(readlink "$command_file") == "$manager" ]]; then return; fi
  [[ ! -e $command_file && ! -L $command_file ]] || fail "已有其他程序占用 $command_file"
  ln -s "$manager" "$command_file"
}

guard_unit() {
  if [[ -e $unit_file || -L $unit_file ]]; then
    [[ -f $unit_file && ! -L $unit_file ]] && grep -Fq 'cindy-host-cn/manage" --serve' "$unit_file" || fail "不修改其他服务 $unit_file"
  fi
}

make_unit() {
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
}

cleanup() {
  local rc=$? file i
  trap - EXIT INT TERM HUP
  if ((switching)); then
    set +e
    echo '新版本未就绪，正在恢复切换前的服务。' >&2
    systemctl --user stop "$unit" >/dev/null 2>&1
    if ((!was_enabled)); then systemctl --user disable "$unit" >/dev/null 2>&1; fi
    for i in "${!files[@]}"; do
      file=${files[$i]}
      if [[ -e $stage/save-$i || -L $stage/save-$i ]]; then
        mv -Tf "$stage/save-$i" "$file" || echo "恢复失败 $file" >&2
      elif [[ -f $file || -L $file ]]; then
        unlink "$file"
      fi
    done
    systemctl --user daemon-reload
    if ((was_enabled)); then systemctl --user enable "$unit" >/dev/null; fi
    if ((was_active)); then
      systemctl --user reset-failed "$unit" >/dev/null 2>&1
      if systemctl --user start "$unit" && (load_config && host_request health); then
        echo '已恢复原服务。' >&2
      else
        echo '请检查 systemctl --user status cindy-host-cn，原服务未能恢复。' >&2
      fi
    fi
    rc=1
  fi
  if [[ -n $stage && $stage == "$base"/.build.* ]]; then rm -rf -- "$stage"; fi
  exit "$rc"
}

begin_change() {
  local i file
  if systemctl --user is-active --quiet "$unit"; then was_active=1; fi
  if systemctl --user is-enabled --quiet "$unit"; then was_enabled=1; fi
  for i in "${!files[@]}"; do
    file=${files[$i]}
    if [[ -e $file || -L $file ]]; then cp -a "$file" "$stage/save-$i"; fi
  done
  switching=1
}

activate() {
  local expected=health
  if [[ $old != "$target" ]]; then probe_release; fi
  if [[ -n $old ]] && systemctl --user is-active --quiet "$unit"; then
    load_config
    if ! expected=$(host_request account); then
      [[ $mode == rollback ]] || fail '原服务状态异常，已取消切换'
      expected=health
    fi
  fi
  begin_change
  ensure_command
  if [[ -f $stage/manage ]]; then mv -Tf "$stage/manage" "$manager"; fi
  if [[ -f $stage/settings ]]; then mv -Tf "$stage/settings" "$base/settings"; fi
  if [[ -f $stage/unit ]]; then mv -Tf "$stage/unit" "$unit_file"; fi
  link_to "$target" "$base/current"
  systemctl --user daemon-reload
  systemctl --user enable "$unit"
  systemctl --user restart "$unit"
  load_config
  host_request "$expected"
  if [[ -n $old && $old != "$target" ]]; then link_to "$old" "$base/previous"; fi
  switching=0
}

install_service() {
  [[ -f $0 ]] || fail '请先把脚本下载为文件，再用 bash 执行'
  . /etc/os-release
  [[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || fail '此脚本的依赖适配 Ubuntu 24.04'
  if [[ -e $command_file || -L $command_file ]]; then
    [[ -L $command_file && $(readlink "$command_file") == "$manager" ]] || fail "已有其他程序占用 $command_file"
  fi
  mkdir -p "$HOME/.local/bin" "$base/releases" "$profile" "$base/vault" "$HOME/projects" "$(dirname "$unit_file")"
  local install_path=$PATH
  local prior_port='' prior_browser='' previous_cli
  local name saved_lan_port='' saved_lan_ip=''
  if [[ -f $base/settings ]]; then
    for name in CINDY_HOST_CLAUDE_BIN CINDY_HOST_CODEX_BIN; do
      if [[ -z ${!name:-} ]]; then
        previous_cli=$(source "$base/settings"; printf '%s' "${!name:-}")
        if [[ -x $previous_cli ]]; then printf -v "$name" '%s' "$previous_cli"; fi
      fi
    done
    saved_lan_port=$(source "$base/settings"; printf '%s' "${lan_port:-}")
    saved_lan_ip=$(source "$base/settings"; printf '%s' "${lan_ip:-}")
    prior_port=$(sed -n 's/^export CINDY_HOST_PORT=//p' "$base/settings")
    prior_browser=$(sed -n 's/^browser_port=//p' "$base/settings")
  fi
  if [[ -n $selected_lan_ip ]]; then selected_lan_port=${selected_lan_port:-3458}; fi
  if ((local_link)); then selected_lan_port=${selected_lan_port:-0}; fi
  selected_lan_port=${selected_lan_port:-${saved_lan_port:-3458}}
  selected_lan_ip=${selected_lan_ip:-$saved_lan_ip}
  port=${port:-${prior_port:-3456}}
  if [[ $port == "$prior_port" ]]; then local_port=${local_port:-$prior_browser}; fi
  valid_port "$port" && valid_port "${local_port:-$port}" || fail '端口配置不正确'
  write_settings >"$stage/settings"
  install_dependencies
  if [[ $(loginctl show-user "$UID" -p Linger --value) != yes ]]; then
    sudo loginctl enable-linger "$(id -un)"
  fi
  systemctl --user show-environment >/dev/null || fail '用户服务不可用，请重新登录 Ubuntu 后重试'
  if [[ $port != "$prior_port" ]] || ! systemctl --user is-active --quiet "$unit"; then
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
  if [[ -n $old ]] && { [[ $selected_lan_port == 0 ]] || grep -aq CINDY_HOST_LAN_DIR "$old/bin/host.mjs"; }; then
    target=$old
  else
    latest
  fi
  prepare_release
  if [[ ! -f $base/system-profile && ! -s $base/unlock ]]; then
    [[ ! -e $base/initialized && ! -e $profile/host-api-token && ! -e $base/vault/keyrings/login.keyring ]] || fail '缺少原密钥环解锁文件，已保留原数据'
    openssl rand -hex 32 | tr -d '\n' > "$stage/unlock"
    mv -T "$stage/unlock" "$base/unlock"
  fi
  if [[ $old != "$target" && -f $target/.manager ]]; then
    install -m 700 "$target/.manager" "$stage/manage"
  else
    install -m 700 "$0" "$stage/manage"
  fi
  make_unit
  if [[ $old == "$target" ]] && cmp -s "$stage/manage" "$manager" && cmp -s "$stage/settings" "$base/settings" && cmp -s "$stage/unit" "$unit_file"; then
    ensure_command
    systemctl --user enable --now "$unit"
    load_config
    host_request health
  else
    activate
  fi
  printf '已安装 Cindy Host 中国版，服务 %s，运行用户 %s。\n' "$unit" "$(id -un)"
  if [[ $(PATH="$install_path" type -P cindy-host || :) != "$command_file" ]]; then
    echo '当前终端请先执行 export PATH="$HOME/.local/bin:$PATH"'
  fi
  if ! grep -qE '^export CINDY_HOST_(CODEX|CLAUDE)_BIN=' "$base/settings"; then
    echo '未找到 AI CLI，配置好 CLI 后可运行 cindy-host install 重新检测。'
  fi
  echo '如需微信登录，请运行 cindy-host login。更新服务请运行 cindy-host update。'
}

uninstall_service() {
  local dir
  [[ -f $unit_file || -n $old ]] || fail '服务尚未安装'
  systemctl --user disable --now "$unit"
  if [[ -f $unit_file ]]; then unlink "$unit_file"; fi
  systemctl --user daemon-reload
  for dir in "$base/current" "$base/previous"; do
    if [[ -L $dir ]]; then unlink "$dir"; fi
  done
  for dir in "$base"/releases/*; do
    [[ ${dir##*/} =~ ^[0-9a-f]{40}-(x64|arm64)$ && -d $dir && ! -L $dir && -f $dir/release.json && -f $dir/cindy-host ]] || continue
    rm -rf -- "$dir"
  done
  printf '服务已卸载。账号目录 %s、配置、密钥环和项目均已保留。运行 cindy-host install 可重新安装。\n' "$profile"
}

if [[ ${BASH_SOURCE[0]} != "$0" ]]; then return 0; fi

base="$HOME/.local/share/cindy-host-cn"
unit=cindy-host-cn.service
unit_file="$HOME/.config/systemd/user/$unit"
manager="$base/manage"
command_file="$HOME/.local/bin/cindy-host"
profile="$base/profile"
if [[ -f $base/system-profile ]]; then profile="$HOME/.local/share/cindy-cn"; fi
mode=install
port=
local_port=
selected_lan_port=
selected_lan_ip=
local_link=0
json=0
if [[ $# == 0 && ( ${0##*/} == cindy-host || $0 == "$manager" ) ]]; then usage; exit 0; fi
case "${1:-}" in
  --help|-h|help) usage; exit 0 ;;
  install|update|rollback|version|status|restart|pair|login|uninstall|--serve|--pair|--login)
    mode=${1#--}; shift ;;
  --version|-v) mode=version; shift ;;
  ''|--port|--local-port|--lan-ip|--lan-port|--local-only) ;;
  *) fail '未知命令，请查看 cindy-host help' ;;
esac
valid_port() { [[ $1 =~ ^[1-9][0-9]{0,4}$ ]] && (( $1 >= 1024 && $1 <= 65535 )); }
while (($#)); do
  case "$mode:$1" in
    install:--local-only) selected_lan_port=0 ;;
    install:--lan-ip)
      [[ ${2:-} =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || fail '请指定本机私有 IPv4 地址'
      selected_lan_ip=$2; shift ;;
    install:--lan-port)
      valid_port "${2:-}" || fail 'HTTPS 端口应为 1024 到 65535 的整数'
      selected_lan_port=$2; shift ;;
    install:--port|install:--local-port|pair:--local-port|login:--local-port)
      valid_port "${2:-}" || fail '端口应为 1024 到 65535 的整数'
      if [[ $1 == --port ]]; then port=$2; else local_port=$2; local_link=1; fi
      shift ;;
    status:--json) json=1 ;;
    *) fail '命令参数不正确，请查看 cindy-host help' ;;
  esac
  shift
done
[[ $(uname -s) == Linux && -d /run/systemd/system ]] || fail '请在使用 systemd 的 Ubuntu 内执行'
((EUID != 0)) || fail '请用平时运行 AI CLI 的普通用户执行，安装依赖时会自动调用 sudo'
export XDG_RUNTIME_DIR="/run/user/$UID"
run="$XDG_RUNTIME_DIR/cindy-host-cn"

case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) fail '仅支持 x86_64 或 ARM64' ;;
esac

switching=0
was_active=0
was_enabled=0
old=
target=
stage=
declare -a files=("$base/current" "$base/previous" "$base/settings" "$manager" "$unit_file" "$command_file")

case "$mode" in
  serve) serve ;;
  version) versions; exit 0 ;;
  status)
    require_install
    if ((json)); then
      if [[ -r $run/bus ]]; then export DBUS_SESSION_BUS_ADDRESS; DBUS_SESSION_BUS_ADDRESS=$(cat "$run/bus"); fi
      exec "$base/current/cindy-host" status --json
    fi
    versions
    systemctl --user is-active --quiet "$unit" || fail '服务未运行'
    host_request status
    printf '本机地址  http://localhost:%s/\n' "${browser_port:-$CINDY_HOST_PORT}"
    exit 0 ;;
esac

mkdir -p "$base"
exec 9>"$base/install.lock"
flock -n 9 || fail '另一个管理操作正在进行，请稍后重试'
guard_unit
if [[ -L $base/current ]]; then old=$(version_path current); fi
if [[ $mode != install ]]; then require_install; fi
case "$mode" in
  pair|login)
    systemctl --user is-active --quiet "$unit" || fail '服务未运行，请执行 cindy-host restart'
    if [[ $mode == login ]]; then
      if [[ $(host_request account) == ready ]]; then host_request pair; exit 0; fi
      DBUS_SESSION_BUS_ADDRESS=$(cat "$run/bus") "$base/current/cindy-host" login --region=cn --method=wechat --no-open >&2
      systemctl --user restart "$unit"
      host_request ready
    fi
    host_request pair; exit 0 ;;
  restart)
    systemctl --user restart "$unit"
    host_request health
    echo 'Cindy Host 已重启。'
    exit 0 ;;
  uninstall) uninstall_service; exit 0 ;;
esac

stage=$(mktemp -d "$base/.build.XXXXXXXX")
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
case "$mode" in
  install)
    install_service >&2
    rm -rf -- "$stage"
    stage=
    host_request pair ;;
  update)
    latest
    if [[ $old == "$target" ]]; then
      echo "已经是最新版本 $rev"
      exit 0
    fi
    prepare_release >&2
    if [[ -f $target/.manager ]]; then
      bash -n "$target/.manager"
      install -m 700 "$target/.manager" "$stage/manage"
    fi
    activate
    versions ;;
  rollback)
    [[ -L $base/previous ]] || fail '没有可回退的版本'
    target=$(version_path previous)
    check_release "$target"
    activate
    versions ;;
esac
