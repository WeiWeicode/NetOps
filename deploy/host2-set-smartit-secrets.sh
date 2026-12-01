#!/bin/sh
# 主機 2(測試區)或主機 3(正式區)的 WSL 準備 SmartIT / NaNa 比對(AV-1)的機密與 Compose 變數:本人執行(AGENT.md §7.5)。兩區共用本腳本(路徑相同)。
#   sudo sh deploy/host2-set-smartit-secrets.sh
# 前提:已執行 deploy/host2-set-secrets.sh(主機 3:host3-set-secrets.sh),$D 與 netops.env 已存在。
# 冪等,已存在的不覆寫:
#   /srv/giganexus/netops-secrets/smartit_db_password   SQL Server 唯讀帳號 netops_reader 的密碼(隱藏輸入;uid 1000、400)
#                                                       還沒拿到密碼時直接 Enter(或 Ctrl+D):建立 0 byte 空檔 = 比對關閉(比照 pa_api_key),
#                                                       手動執行 docker compose 時也找得到這個檔
#   /srv/giganexus/deploy/netops.env                    只補缺少的 SMARTIT_DB_HOST、SMARTIT_DB_PORT、SMARTIT_DB_USER、SMARTIT_DB_NAME、NANA_DB_NAME
# 要換密碼:sudo rm /srv/giganexus/netops-secrets/smartit_db_password 再執行一次(空檔會再問一次)。
# 正式區 netops.env 不可寫 SMARTIT_DB_PASSWORD(明文)或 SMARTIT_DB_ENCRYPT=0,deploy-prod 會失敗。
# 不會顯示密碼。
set -eu
umask 077
D=/srv/giganexus/netops-secrets
ENV_FILE=/srv/giganexus/deploy/netops.env
F="$D/smartit_db_password"
[ "$(id -u)" = 0 ] || { echo "請用 sudo 執行(要設定檔案擁有者 uid 1000)" >&2; exit 1; }
# 不跟隨符號連結(避免 chown / 寫入落到別的檔案;security-auditor L5、Gemini 審查 M3)
[ ! -L "$D" ] || { echo "$D 是符號連結,拒絕處理" >&2; exit 1; }
[ -d "$D" ] || { echo "找不到 $D(先執行 deploy/host2-set-secrets.sh 或 host3-set-secrets.sh)" >&2; exit 1; }
[ ! -L "$ENV_FILE" ] || { echo "$ENV_FILE 是符號連結,拒絕處理" >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "找不到 $ENV_FILE(先執行 deploy/host2-set-secrets.sh 或 host3-set-secrets.sh)" >&2; exit 1; }
[ ! -L "$F" ] || { echo "$F 是符號連結,拒絕處理" >&2; exit 1; }
[ ! -e "$F" ] || [ -f "$F" ] || { echo "$F 不是一般檔案,拒絕處理" >&2; exit 1; }

# ---------- 密碼檔 ----------
if [ ! -s "$F" ]; then
  [ -t 0 ] || { echo "請在終端機執行(要隱藏輸入密碼)" >&2; exit 1; }
  printf 'SmartIT 唯讀帳號 netops_reader 的密碼(輸入時不顯示;還沒有就直接按 Enter):'
  # 先設 trap 再關回顯:中斷時恢復終端機並結束
  trap 'stty echo 2>/dev/null || true' EXIT; trap 'stty echo 2>/dev/null || true; echo; exit 130' INT TERM
  stty -echo
  # Ctrl+D(EOF):沒輸入任何字元時視同直接 Enter;已輸入內容但沒按 Enter 時保留內容
  IFS= read -r PW || [ -n "${PW:-}" ] || PW=""
  stty echo 2>/dev/null || true; trap - EXIT INT TERM; echo
  # netops-api 讀機密檔會去掉頭尾空白,這樣的密碼一定登入失敗
  case "$PW" in [[:space:]]*|*[[:space:]]) echo "密碼頭尾不可有空白,沒有寫入" >&2; exit 1 ;; esac
  # 先寫暫存檔(umask 077 → 600)、設好擁有者與權限再改名:不會有權限較寬或寫一半的密碼檔
  tmp="$(mktemp "$D/.smartit_db_password.XXXXXX")"
  trap 'rm -f "$tmp"' EXIT
  trap 'rm -f "$tmp"; exit 130' INT TERM
  printf '%s' "$PW" > "$tmp"
  chown 1000:1000 "$tmp"; chmod 400 "$tmp"
  mv -f "$tmp" "$F"
  trap - EXIT INT TERM
  if [ -n "$PW" ]; then
    echo "已寫入 smartit_db_password"
  else
    echo "smartit_db_password 為空檔:SmartIT 比對維持關閉(拿到密碼後刪除此檔再執行一次)"
  fi
  unset PW
else
  echo "smartit_db_password 已存在,不覆寫"
  [ -f "$F" ] && [ ! -L "$F" ] || { echo "$F 不是一般檔案,拒絕處理" >&2; exit 1; }
  chown -h 1000:1000 "$F"; chmod 400 "$F"
fi

# ---------- Compose 變數(只補缺少的;值已存在就不動) ----------
# 最後一行沒有換行時先補換行(避免接在上一行後面);export KEY= 或開頭有空白的寫法也算已存在
[ -z "$(tail -c 1 "$ENV_FILE")" ] || echo >> "$ENV_FILE"
add() { grep -qE "^[[:space:]]*(export[[:space:]]+)?$1=" "$ENV_FILE" || { echo "$1=$2" >> "$ENV_FILE"; echo "netops.env 新增 $1"; }; }
add SMARTIT_DB_HOST 10.10.130.190
add SMARTIT_DB_PORT 1433
add SMARTIT_DB_USER netops_reader
add SMARTIT_DB_NAME SmartIT
add NANA_DB_NAME NaNa
chmod 644 "$ENV_FILE"

ls -l "$F"
echo "完成。重跑 CI 部署(測試區:develop 的 pipeline;正式區:main 的 deploy-prod)後,NetOps 的 IP 對照表 API(GET /api/netops/ip-name-smartit-status)可看比對狀態。"
echo "只限測試區(主機 2)要手動套用時,在 NetOps repo 根目錄執行(主機 3 不適用,一律經 deploy-prod):"
echo "  docker compose --env-file $ENV_FILE -f deploy/docker-compose.yml up -d --no-deps --wait --force-recreate netops-api"
