#!/bin/sh
# 主機 2(測試區)或主機 3(正式區)的 WSL 準備 SmartIT / NaNa 比對(AV-1)的機密與 Compose 變數:本人執行(AGENT.md §7.5)。
#   sudo sh deploy/host2-set-smartit-secrets.sh
# 冪等,已存在的不覆寫:
#   /srv/giganexus/netops-secrets/smartit_db_password   SQL Server 唯讀帳號 netops_reader 的密碼(隱藏輸入;uid 1000、400)
#   /srv/giganexus/deploy/netops.env                    只補缺少的 SMARTIT_DB_HOST、SMARTIT_DB_PORT、SMARTIT_DB_USER、SMARTIT_DB_NAME、NANA_DB_NAME
# 要換密碼:sudo rm /srv/giganexus/netops-secrets/smartit_db_password 再執行一次。之後重跑 CI 部署(或 docker compose up -d netops-api)才會生效。
# 不會顯示密碼。
set -eu
umask 077
D=/srv/giganexus/netops-secrets
ENV_FILE=/srv/giganexus/deploy/netops.env
F="$D/smartit_db_password"
[ "$(id -u)" = 0 ] || { echo "請用 sudo 執行(要設定檔案擁有者 uid 1000)" >&2; exit 1; }
[ -d "$D" ] || { echo "找不到 $D(先執行 deploy/host2-set-secrets.sh 或 host3-set-secrets.sh)" >&2; exit 1; }

# ---------- 密碼檔 ----------
# 不跟隨符號連結(避免 chown 把別的檔案交給 uid 1000;security-auditor L5)
[ ! -L "$F" ] || { echo "$F 是符號連結,拒絕處理" >&2; exit 1; }
if [ ! -s "$F" ]; then
  [ -t 0 ] || { echo "請在終端機執行(要隱藏輸入密碼)" >&2; exit 1; }
  printf 'SmartIT 唯讀帳號 netops_reader 的密碼(輸入時不顯示):'
  # 先設 trap 再關回顯:中斷時恢復終端機並結束
  trap 'stty echo' EXIT; trap 'stty echo; exit 130' INT TERM
  stty -echo; IFS= read -r PW; stty echo; trap - EXIT INT TERM; echo
  [ -n "$PW" ] || { echo "密碼是空的,沒有寫入" >&2; exit 1; }
  printf '%s' "$PW" > "$F"; unset PW
  echo "已寫入 smartit_db_password"
else
  echo "smartit_db_password 已存在,不覆寫"
fi
chown -h 1000:1000 "$F"; chmod 400 "$F"

# ---------- Compose 變數(只補缺少的;值已存在就不動) ----------
touch "$ENV_FILE"
add() { grep -q "^$1=" "$ENV_FILE" || { echo "$1=$2" >> "$ENV_FILE"; echo "netops.env 新增 $1"; }; }
add SMARTIT_DB_HOST 10.10.130.190
add SMARTIT_DB_PORT 1433
add SMARTIT_DB_USER netops_reader
add SMARTIT_DB_NAME SmartIT
add NANA_DB_NAME NaNa
chmod 644 "$ENV_FILE"

ls -l "$F"
echo "完成。重跑 CI 部署(develop / main)或在 deploy 目錄 docker compose up -d netops-api 後,NetOps 的 IP 對照表 API(GET /api/netops/ip-name-smartit-status)可看比對狀態。"
