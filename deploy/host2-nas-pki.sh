#!/bin/sh
# 主機 2(測試區 WSL)群暉 NAS Syslog 專用 TLS PKI(NS-5;ARCHITECTURE D53、docs/NAS-SYSLOG-PLAN.md §2.1 / §7.3):
# 本人以 root 執行,私鑰不離開主機、不印在畫面(AGENT.md §7.5)。正式區由 host3-nas-pki.sh 呼叫本腳本(NAS_PKI_ENV=prod)。
#   sudo sh host2-nas-pki.sh init                       建專用 CA 並匯出公開 nas-ca.crt 供 DSM 匯入(已存在不動)
#   sudo sh host2-nas-pki.sh server [--renew]           簽接收端 server.crt / server.key(SAN 含主機 IP;--renew 先備份再重簽)
#   sudo sh host2-nas-pki.sh import-server <CERT檔> [--force] 匯入既有的伺服器憑證與私鑰(私鑰隱藏輸入;檢查 SAN 含主機 IP;--force 先備份再覆蓋)
#   sudo sh host2-nas-pki.sh import-mirror-ca <CA檔>    (正式區用)匯入測試區 nas-ca.crt 供轉送驗證(寫入 mirror-test-ca.crt)
#   sudo sh host2-nas-pki.sh status                     列出 CA、server.crt、mirror-test-ca.crt 的到期日與指紋
#
# 檔案位置:
#   /srv/giganexus/netops-nas-ca/          root 700(絕不掛進任何容器)
#     ca.key                               CA 私鑰,root 400
#     ca.crt                               CA 憑證(公開)
#     issued/<序號>.crt、issued.txt        已簽發憑證副本與清單
#   /srv/giganexus/netops-nas-tls/         唯讀掛到 netops-nas-receiver 的 /run/nas-tls
#     nas-ca.crt                           = ca.crt,644(公開部分,可複製給 DSM Log Center 匯入)
#     server.crt                           644
#     server.key                           1000:1000 400(容器內 node 使用者 uid 1000 可讀)
#     mirror-test-ca.crt                   (選用,僅主機 3)主機 2 測試區的公開 CA,644
# 演算法:RSA + SHA-256(CA 4096 bit / 10 年;伺服器 3072 bit / 825 天;DSM 7.3.2 相容)。
set -eu
umask 077

PKI_ENV="${NAS_PKI_ENV:-test}"
case "$PKI_ENV" in
  test)
    SERVER_IP="${NAS_SERVER_IP:-10.10.130.124}"
    CA_NAME="GigaNexus NetOps NAS CA (test)"
    ;;
  prod)
    SERVER_IP="${NAS_SERVER_IP:-10.10.130.122}"
    CA_NAME="GigaNexus NetOps NAS CA (prod)"
    ;;
  *)
    echo "錯誤:NAS_PKI_ENV 只能是 test 或 prod:$PKI_ENV" >&2
    exit 1
    ;;
esac

CA_DIR=/srv/giganexus/netops-nas-ca
TLS_DIR=/srv/giganexus/netops-nas-tls
ENV_FILE=/srv/giganexus/deploy/netops.env
CA_DAYS=3650
LEAF_DAYS=825
SERVER_BITS=3072

die() { echo "錯誤:$*" >&2; exit 1; }
usage() { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

[ "$(id -u)" = 0 ] || die "請用 sudo 執行"
command -v openssl >/dev/null || die "WSL 沒有 openssl"
grep -qx "GW_ENV=$PKI_ENV" "$ENV_FILE" 2>/dev/null || die "$ENV_FILE 不是 $PKI_ENV 設定(請先確認 netops.env 的 GW_ENV)"

serial() { echo "0x$(openssl rand -hex 16)"; }
fp() { openssl x509 -in "$1" -noout -fingerprint -sha256 | cut -d= -f2; }
enddate() { openssl x509 -in "$1" -noout -enddate | cut -d= -f2; }

ensure_tls_dir() {
  if [ -L "$TLS_DIR" ]; then die "$TLS_DIR 是符號連結,停止"; fi
  if [ ! -d "$TLS_DIR" ]; then
    install -d -m 755 -o root -g root "$TLS_DIR"
  fi
}

need_ca() {
  [ -f "$CA_DIR/ca.key" ] && [ -f "$CA_DIR/ca.crt" ] || die "CA 還沒建立,先執行 init"
  [ ! -L "$CA_DIR" ] && [ ! -L "$CA_DIR/ca.key" ] || die "$CA_DIR 或 ca.key 是符號連結,停止"
  [ "$(stat -c '%u %a' "$CA_DIR")" = "0 700" ] || die "$CA_DIR 權限不是 root 700($(stat -c '%U %a' "$CA_DIR")),先人工確認"
  [ "$(stat -c '%u %a' "$CA_DIR/ca.key")" = "0 400" ] || die "ca.key 權限不是 root 400,先人工確認"
}

# 在安全目錄建立暫存工作目錄,結束時清除(私鑰不經 /tmp)
WORK=""
cleanup() {
  if [ -t 0 ]; then stty echo 2>/dev/null || true; fi
  if [ -n "$WORK" ]; then rm -rf "$WORK"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM PIPE
mkwork() {
  if [ ! -d "$CA_DIR" ]; then install -d -m 700 -o root -g root "$CA_DIR"; fi
  WORK="$(mktemp -d "$CA_DIR/.work.XXXXXX")"
}
ossl() { openssl "$@" 2>"$WORK/err" || { cat "$WORK/err" >&2; return 1; }; }

ensure_env_default() {
  if ! grep -q '^NETOPS_NAS_RECEIVER=' "$ENV_FILE"; then
    [ -z "$(tail -c1 "$ENV_FILE")" ] || echo >> "$ENV_FILE"
    echo 'NETOPS_NAS_RECEIVER=0' >> "$ENV_FILE"
    echo "netops.env 新增 NETOPS_NAS_RECEIVER=0(備妥防火牆與 DSM 後再改 1)"
  fi
}

print_env_hint() {
  echo
  echo "== 請確認 $ENV_FILE 內含以下設定(備妥防火牆與 DSM 後將 NETOPS_NAS_RECEIVER 改為 1)=="
  echo "NETOPS_NAS_RECEIVER=0"
  echo "NAS_ALLOWED_HOSTS=GSMC-NAS"
  echo "NETOPS_NAS_TLS_HOST_DIR=$TLS_DIR"
  echo "NAS_TLS_CERT_FILE=/run/nas-tls/server.crt"
  echo "NAS_TLS_KEY_FILE=/run/nas-tls/server.key"
}

cmd_init() {
  ensure_tls_dir
  if [ -f "$CA_DIR/ca.key" ] || [ -f "$CA_DIR/ca.crt" ]; then
    [ -f "$CA_DIR/ca.key" ] && [ -f "$CA_DIR/ca.crt" ] || die "$CA_DIR 只有 ca.key 或 ca.crt 其中一個,先人工確認,不自動覆寫"
    echo "CA 已存在,不重建:$(openssl x509 -in "$CA_DIR/ca.crt" -noout -subject | sed 's/^subject=//')"
  else
    install -d -m 700 -o root -g root "$CA_DIR" "$CA_DIR/issued"
    mkwork
    cat > "$WORK/ca.ext" <<'EOF'
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
EOF
    ossl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:4096 -out "$WORK/ca.key" || die "產生 CA 私鑰失敗"
    ossl req -new -key "$WORK/ca.key" -subj "/O=GigaNexus/OU=NetOps/CN=$CA_NAME" -out "$WORK/ca.csr" || die "產生 CA 憑證要求失敗"
    ossl x509 -req -in "$WORK/ca.csr" -signkey "$WORK/ca.key" -set_serial "$(serial)" -days "$CA_DAYS" -sha256 \
      -extfile "$WORK/ca.ext" -out "$WORK/ca.crt" || die "產生 CA 憑證失敗"
    install -m 400 -o root -g root "$WORK/ca.key" "$CA_DIR/ca.key"
    install -m 644 -o root -g root "$WORK/ca.crt" "$CA_DIR/ca.crt"
    echo "已建立 CA:$CA_NAME(到期 $(enddate "$CA_DIR/ca.crt"))"
  fi
  [ -d "$CA_DIR/issued" ] || install -d -m 700 -o root -g root "$CA_DIR/issued"
  install -m 644 -o root -g root "$CA_DIR/ca.crt" "$TLS_DIR/nas-ca.crt"
  ensure_env_default
  echo "CA 公開憑證(匯入 DSM Log Center 用):$TLS_DIR/nas-ca.crt"
  echo "主體:$(openssl x509 -in "$CA_DIR/ca.crt" -noout -subject | sed 's/^subject=//')"
  echo "到期:$(enddate "$CA_DIR/ca.crt")"
  echo "SHA-256 指紋:$(fp "$CA_DIR/ca.crt")"
}

cmd_server() {
  case "${1:-}" in ''|--renew) ;; *) die "server 只接受 --renew:$1" ;; esac
  need_ca
  ensure_tls_dir
  if [ -f "$TLS_DIR/server.crt" ] || [ -f "$TLS_DIR/server.key" ]; then
    old="$(enddate "$TLS_DIR/server.crt" 2>/dev/null)" || old=""
    [ "${1:-}" = "--renew" ] || die "$TLS_DIR 已有 server.crt / server.key(到期 ${old:-不明});要重簽加 --renew"
  fi
  mkwork
  cat > "$WORK/s.ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:$SERVER_IP
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
EOF
  ossl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:"$SERVER_BITS" -out "$WORK/server.key" || die "產生接收端私鑰失敗"
  ossl req -new -key "$WORK/server.key" -subj "/O=GigaNexus/OU=NetOps/CN=$SERVER_IP" -out "$WORK/server.csr" || die "產生接收端憑證要求失敗"
  s="$(serial)"
  ossl x509 -req -in "$WORK/server.csr" -CA "$CA_DIR/ca.crt" -CAkey "$CA_DIR/ca.key" -set_serial "$s" \
    -days "$LEAF_DAYS" -sha256 -extfile "$WORK/s.ext" -out "$WORK/server.crt" || die "簽發伺服器憑證失敗"
  openssl verify -CAfile "$CA_DIR/ca.crt" "$WORK/server.crt" >/dev/null || die "簽發的伺服器憑證驗證失敗"

  hex="$(openssl x509 -in "$WORK/server.crt" -noout -serial | cut -d= -f2)"
  install -m 644 -o root -g root "$WORK/server.crt" "$CA_DIR/issued/$hex.crt"
  printf '%s\t%s\t%s\t%s\tIP:%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$hex" "$(enddate "$WORK/server.crt")" \
    "$(openssl x509 -in "$WORK/server.crt" -noout -subject | sed 's/^subject=//')" "$SERVER_IP" >> "$CA_DIR/issued.txt"
  chmod 644 "$CA_DIR/issued.txt"

  install -m 644 -o root -g root "$WORK/server.crt" "$TLS_DIR/.server.crt.new"
  install -m 400 -o 1000 -g 1000 "$WORK/server.key" "$TLS_DIR/.server.key.new"
  if [ -f "$TLS_DIR/server.crt" ] || [ -f "$TLS_DIR/server.key" ]; then
    TS="$(date +%Y%m%d%H%M%S)"
    for f in server.crt server.key; do if [ -f "$TLS_DIR/$f" ]; then cp -p "$TLS_DIR/$f" "$CA_DIR/$f.bak-$TS"; fi; done
    echo "舊的 server.crt / server.key 已備份到 $CA_DIR/*.bak-$TS"
  fi
  mv -f "$TLS_DIR/.server.key.new" "$TLS_DIR/server.key"
  mv -f "$TLS_DIR/.server.crt.new" "$TLS_DIR/server.crt"
  ensure_env_default
  echo "已簽發接收端憑證:$TLS_DIR/server.crt(SAN IP:$SERVER_IP,到期 $(enddate "$TLS_DIR/server.crt"))"
  echo "SHA-256 指紋:$(fp "$TLS_DIR/server.crt")"
  ls -l "$TLS_DIR"
  print_env_hint
}

cmd_import_server() {
  CERT_SRC="${1:-}"
  FORCE="${2:-}"
  [ -n "$CERT_SRC" ] && [ -f "$CERT_SRC" ] || die "用法:import-server <伺服器憑證 PEM 檔> [--force]"
  case "$FORCE" in ''|--force) ;; *) die "import-server 只接受 --force:$FORCE" ;; esac
  ensure_tls_dir
  if [ -f "$TLS_DIR/server.crt" ] || [ -f "$TLS_DIR/server.key" ]; then
    old="$(enddate "$TLS_DIR/server.crt" 2>/dev/null)" || old=""
    [ "$FORCE" = "--force" ] || die "$TLS_DIR 已有 server.crt / server.key(到期 ${old:-不明});要覆蓋請加 --force(會先備份舊檔)"
  fi
  mkwork
  openssl x509 -in "$CERT_SRC" -out "$WORK/server.crt" 2>/dev/null || die "$CERT_SRC 不是有效的 PEM 憑證"
  # 建議 7(b): 驗證憑證 SAN 含本機伺服器 IP
  openssl x509 -in "$WORK/server.crt" -noout -checkip "$SERVER_IP" >/dev/null 2>&1 \
    || die "$CERT_SRC 的 SAN 未包含本機 IP $SERVER_IP,拒絕匯入"

  echo "請貼上對應的 PEM 私鑰(輸入已隱藏,貼完後按 Ctrl-D 結束):"
  if [ -t 0 ]; then stty -echo; fi
  cat > "$WORK/server.key"
  if [ -t 0 ]; then stty echo; echo; fi

  [ -s "$WORK/server.key" ] || die "未輸入私鑰"
  # 建議 7(c): POSIX sh 無 pipefail,先分步寫入暫存檔並檢查非空後再算雜湊
  ossl x509 -in "$WORK/server.crt" -noout -pubkey -out "$WORK/cert.pub.pem" || die "無法讀取憑證公鑰"
  ossl pkey -pubin -in "$WORK/cert.pub.pem" -outform DER -out "$WORK/cert.pub.der" || die "無法轉換憑證公鑰"
  ossl pkey -in "$WORK/server.key" -pubout -outform DER -out "$WORK/key.pub.der" || die "私鑰格式無效(須為未加密 PEM 私鑰)"
  [ -s "$WORK/cert.pub.der" ] && [ -s "$WORK/key.pub.der" ] || die "公鑰輸出為空,已中止"
  cert_pub="$(sha256sum "$WORK/cert.pub.der" | cut -d' ' -f1)"
  key_pub="$(sha256sum "$WORK/key.pub.der" | cut -d' ' -f1)"
  [ "$cert_pub" = "$key_pub" ] || die "憑證與私鑰不匹配,已中止"

  install -m 644 -o root -g root "$WORK/server.crt" "$TLS_DIR/.server.crt.new"
  install -m 400 -o 1000 -g 1000 "$WORK/server.key" "$TLS_DIR/.server.key.new"
  # 建議 7(a): 覆蓋前備份舊檔至 root 700 的 $CA_DIR
  if [ -f "$TLS_DIR/server.crt" ] || [ -f "$TLS_DIR/server.key" ]; then
    [ -d "$CA_DIR" ] || install -d -m 700 -o root -g root "$CA_DIR"
    TS="$(date +%Y%m%d%H%M%S)"
    for f in server.crt server.key; do if [ -f "$TLS_DIR/$f" ]; then cp -p "$TLS_DIR/$f" "$CA_DIR/$f.bak-$TS"; fi; done
    echo "舊的 server.crt / server.key 已備份到 $CA_DIR/*.bak-$TS"
  fi
  mv -f "$TLS_DIR/.server.key.new" "$TLS_DIR/server.key"
  mv -f "$TLS_DIR/.server.crt.new" "$TLS_DIR/server.crt"
  ensure_env_default
  echo "已匯入伺服器憑證與私鑰:$TLS_DIR/server.crt(SAN IP:$SERVER_IP,到期 $(enddate "$TLS_DIR/server.crt"))"
  ls -l "$TLS_DIR"
  print_env_hint
}

cmd_import_mirror_ca() {
  CA_SRC="${1:-}"
  [ -n "$CA_SRC" ] && [ -f "$CA_SRC" ] || die "用法:import-mirror-ca <測試區 nas-ca.crt>"
  ensure_tls_dir
  mkwork
  openssl x509 -in "$CA_SRC" -out "$WORK/mirror-ca.crt" 2>/dev/null || die "$CA_SRC 不是有效的 PEM 憑證"
  install -m 644 -o root -g root "$WORK/mirror-ca.crt" "$TLS_DIR/mirror-test-ca.crt"
  echo "已匯入測試區 CA 憑證:$TLS_DIR/mirror-test-ca.crt"
  echo "主體:$(openssl x509 -in "$TLS_DIR/mirror-test-ca.crt" -noout -subject | sed 's/^subject=//')"
  echo "到期:$(enddate "$TLS_DIR/mirror-test-ca.crt")"
  echo "SHA-256 指紋:$(fp "$TLS_DIR/mirror-test-ca.crt")"
}

cmd_status() {
  if [ -f "$CA_DIR/ca.crt" ]; then
    printf '%-18s %s | 到期 %s\n' "CA" "$(openssl x509 -in "$CA_DIR/ca.crt" -noout -subject | sed 's/^subject=//')" "$(enddate "$CA_DIR/ca.crt")"
    printf '%-18s %s\n' "CA SHA-256" "$(fp "$CA_DIR/ca.crt")"
  else
    echo "CA                 (尚未建立)"
  fi
  if [ -f "$TLS_DIR/server.crt" ]; then
    printf '%-18s %s | 到期 %s\n' "server.crt" "$(openssl x509 -in "$TLS_DIR/server.crt" -noout -ext subjectAltName 2>/dev/null | tail -n 1 | sed 's/^[[:space:]]*//')" "$(enddate "$TLS_DIR/server.crt")"
  else
    echo "server.crt         (尚未簽發或匯入)"
  fi
  if [ -f "$TLS_DIR/mirror-test-ca.crt" ]; then
    printf '%-18s %s | 到期 %s\n' "mirror-test-ca" "$(openssl x509 -in "$TLS_DIR/mirror-test-ca.crt" -noout -subject | sed 's/^subject=//')" "$(enddate "$TLS_DIR/mirror-test-ca.crt")"
  fi
  ls -l "$TLS_DIR" 2>/dev/null || true
}

case "${1:-}" in
  init) cmd_init ;;
  server) shift; cmd_server "$@" ;;
  import-server) shift; cmd_import_server "$@" ;;
  import-mirror-ca) shift; cmd_import_mirror_ca "$@" ;;
  status) cmd_status ;;
  *) usage ;;
esac
