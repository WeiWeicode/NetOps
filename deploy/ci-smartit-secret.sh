#!/bin/sh
# CI 部署用(AV-1):決定 Compose secret smartit_db_password 要掛哪個檔,把路徑印在 stdout。
#   SMARTIT_DB_PASSWORD_HOST_FILE="$(sh deploy/ci-smartit-secret.sh [quiet|info|warn])" || exit 1
#   export SMARTIT_DB_PASSWORD_HOST_FILE
# - $NETOPS_SECRETS_DIR/smartit_db_password 是一般檔(不是符號連結)→ 印出這個路徑(明確指定,蓋過 netops.env 殘留的值;Gemini 審查 M1)
#   只檢查檔案型態,不讀內容(檔案是 uid 1000、400,gitlab-runner 讀不到);0 byte 空檔 = 比對關閉
# - 不存在 → 印出 /dev/null(空內容 = 比對關閉),不讓部署失敗;第 1 個參數決定提示等級
# - 是符號連結、目錄或其他非一般檔 → 失敗(不掛載來路不明的檔案)
set -eu
F="${NETOPS_SECRETS_DIR:?缺少 NETOPS_SECRETS_DIR}/smartit_db_password"
if [ -L "$F" ]; then
  echo "FAIL $F 是符號連結,拒絕掛載(刪除後執行 deploy/host2-set-smartit-secrets.sh 重建)" >&2; exit 1
fi
if [ -f "$F" ]; then
  echo "$F"
elif [ -e "$F" ]; then
  echo "FAIL $F 不是一般檔案,拒絕掛載" >&2; exit 1
else
  case "${1:-quiet}" in
    info) echo "INFO 沒有 smartit_db_password:SmartIT 比對維持關閉" >&2 ;;
    warn) echo "WARN 沒有 $F:SmartIT 比對關閉(其他功能照常部署;要啟用請執行 deploy/host2-set-smartit-secrets.sh)" >&2 ;;
  esac
  echo /dev/null
fi
