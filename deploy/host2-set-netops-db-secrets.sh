#!/bin/sh
# 主機 2(測試區)或主機 3(正式區)的 WSL 準備 NetOps 自有 SQL Server 帳號(D51,docs/INCIDENT-REPORT-PLAN.md §3.6)的機密與 Compose 變數:
# 本人執行(AGENT.md §7.5)。兩區共用本腳本,用參數指定部署區:
#   主機 2:sudo sh host2-set-netops-db-secrets.sh test     → 帳號 netops_app,資料庫 giganexus_gw_test
#   主機 3:sudo sh host2-set-netops-db-secrets.sh prod     → 帳號 netops_prod_app,資料庫 giganexus_gw
# 前提:已執行 deploy/host2-set-secrets.sh(主機 3:host3-set-secrets.sh),$D 與 netops.env 已存在;帳號已依 deploy/db/README.md 建立。
# 冪等,已存在的不覆寫:
#   /srv/giganexus/netops-secrets/netops_db_password   app 帳號密碼(隱藏輸入;uid 1000、400)
#   /srv/giganexus/deploy/netops.env                   只補缺少的 NETOPS_DB_HOST、NETOPS_DB_PORT、NETOPS_DB_NAME、NETOPS_DB_USER
# migrate 帳號(netops_migrate / netops_prod_migrate)不放在任何主機。
# 要換密碼:sudo rm /srv/giganexus/netops-secrets/netops_db_password 再執行一次。
# 正式區 netops.env 不可寫 NETOPS_DB_PASSWORD(明文)。不會顯示密碼。
set -eu
umask 077
case "${1:-}" in
  test) DB_USER=netops_app;      DB_NAME=giganexus_gw_test ;;
  prod) DB_USER=netops_prod_app; DB_NAME=giganexus_gw ;;
  *) echo "用法:sudo sh $0 test|prod(主機 2 = test、主機 3 = prod)" >&2; exit 1 ;;
esac
D=/srv/giganexus/netops-secrets
ENV_FILE=/srv/giganexus/deploy/netops.env
F="$D/netops_db_password"
[ "$(id -u)" = 0 ] || { echo "請用 sudo 執行(要設定檔案擁有者 uid 1000)" >&2; exit 1; }
# 不跟隨符號連結(比照 host2-set-smartit-secrets.sh)
[ ! -L "$D" ] || { echo "$D 是符號連結,拒絕處理" >&2; exit 1; }
[ -d "$D" ] || { echo "找不到 $D(先執行 deploy/host2-set-secrets.sh 或 host3-set-secrets.sh)" >&2; exit 1; }
[ ! -L "$ENV_FILE" ] || { echo "$ENV_FILE 是符號連結,拒絕處理" >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "找不到 $ENV_FILE(先執行 deploy/host2-set-secrets.sh 或 host3-set-secrets.sh)" >&2; exit 1; }
[ ! -L "$F" ] || { echo "$F 是符號連結,拒絕處理" >&2; exit 1; }
[ ! -e "$F" ] || [ -f "$F" ] || { echo "$F 不是一般檔案,拒絕處理" >&2; exit 1; }

# 部署區防呆:netops.env 已有 GW_ENV 時要和參數一致(避免在主機 3 寫入測試帳號,或反過來)
GW_ENV_NOW="$(sed -n 's/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}GW_ENV=//p' "$ENV_FILE" | tail -n 1 | tr -d "\"' \r")"
if [ -n "$GW_ENV_NOW" ] && [ "$GW_ENV_NOW" != "$1" ]; then
  echo "netops.env 的 GW_ENV=$GW_ENV_NOW,和參數 $1 不一致,沒有寫入" >&2; exit 1
fi

# ---------- 密碼檔 ----------
if [ ! -s "$F" ]; then
  [ -t 0 ] || { echo "請在終端機執行(要隱藏輸入密碼)" >&2; exit 1; }
  printf 'SQL Server 帳號 %s 的密碼(輸入時不顯示):' "$DB_USER"
  trap 'stty echo 2>/dev/null || true' EXIT; trap 'stty echo 2>/dev/null || true; echo; exit 130' INT TERM
  stty -echo
  IFS= read -r PW || [ -n "${PW:-}" ] || PW=""
  stty echo 2>/dev/null || true; trap - EXIT INT TERM; echo
  [ -n "$PW" ] || { echo "密碼不可空白,沒有寫入" >&2; exit 1; }
  # netops-api 讀機密檔會去掉頭尾空白,這樣的密碼一定登入失敗
  case "$PW" in [[:space:]]*|*[[:space:]]) echo "密碼頭尾不可有空白,沒有寫入" >&2; exit 1 ;; esac
  # 先寫暫存檔、設好擁有者與權限再改名:不會有權限較寬或寫一半的密碼檔
  tmp="$(mktemp "$D/.netops_db_password.XXXXXX")"
  trap 'rm -f "$tmp"' EXIT
  trap 'rm -f "$tmp"; exit 130' INT TERM
  printf '%s' "$PW" > "$tmp"
  chown 1000:1000 "$tmp"; chmod 400 "$tmp"
  mv -f "$tmp" "$F"
  trap - EXIT INT TERM
  unset PW
  echo "已寫入 netops_db_password($DB_USER)"
else
  echo "netops_db_password 已存在,不覆寫"
  chown -h 1000:1000 "$F"; chmod 400 "$F"
fi

# ---------- Compose 變數(只補缺少的;值已存在就不動) ----------
[ -z "$(tail -c 1 "$ENV_FILE")" ] || echo >> "$ENV_FILE"
add() { grep -qE "^[[:space:]]*(export[[:space:]]+)?$1=" "$ENV_FILE" || { echo "$1=$2" >> "$ENV_FILE"; echo "netops.env 新增 $1"; }; }
add NETOPS_DB_HOST 10.10.130.220
add NETOPS_DB_PORT 1433
add NETOPS_DB_NAME "$DB_NAME"
add NETOPS_DB_USER "$DB_USER"
chmod 644 "$ENV_FILE"

ls -l "$F"
echo "完成。netops-api 要到 DB-1 合併部署後才會讀這些設定(docs/INCIDENT-REPORT-PLAN.md §6),現在不用重啟容器。"
