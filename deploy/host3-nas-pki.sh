#!/bin/sh
# 主機 3(正式區 WSL)群暉 NAS Syslog 專用 TLS PKI(NS-5;ARCHITECTURE D53、docs/NAS-SYSLOG-PLAN.md §2.1 / §7.3):
# 本人以 root 執行(與 host2-nas-pki.sh 放在同一個 root 擁有的目錄,目錄與兩支腳本皆須 root 擁有且群組 / 其他人不可寫)。
#   sudo sh host3-nas-pki.sh init                       建正式區專用 CA 並匯出 nas-ca.crt 供 DSM 匯入
#   sudo sh host3-nas-pki.sh server [--renew]           簽正式區接收端 server.crt / server.key(SAN IP:10.10.130.122)
#   sudo sh host3-nas-pki.sh import-server <CERT檔> [--force] 匯入既有憑證與私鑰(私鑰隱藏輸入)
#   sudo sh host3-nas-pki.sh import-mirror-ca <CA檔>    匯入主機 2 測試區 nas-ca.crt 供正式區轉送驗證
#   sudo sh host3-nas-pki.sh status                     列出憑證到期日與指紋
set -eu
ENV_FILE=/srv/giganexus/deploy/netops.env
[ "$(id -u)" = 0 ] || { echo "請用 sudo 執行" >&2; exit 1; }
grep -qx 'GW_ENV=prod' "$ENV_FILE" 2>/dev/null || { echo "$ENV_FILE 不是正式區設定(先執行 host3-set-secrets.sh)" >&2; exit 1; }
DIR="$(dirname "$0")"
H="$DIR/host2-nas-pki.sh"
[ -d "$DIR" ] && [ ! -L "$DIR" ] || { echo "目錄 $DIR 無效或為符號連結" >&2; exit 1; }
# 建議 8: 同時檢查所在目錄屬於 root 且群組 / 其他人不可寫(防止 TOCTOU 置換腳本)
case "$(stat -c '%u %A' "$DIR")" in "0 d"????"-"??"-"*) ;; *) echo "目錄 $DIR 要屬於 root 且群組 / 其他人不可寫(先 sudo chown root:root、chmod 755)" >&2; exit 1 ;; esac
[ -f "$H" ] && [ ! -L "$H" ] || { echo "找不到 $H 或其為符號連結(與本腳本放在同一個目錄)" >&2; exit 1; }
case "$(stat -c '%u %A' "$H")" in "0 -"????"-"??"-"*) ;; *) echo "$H 要屬於 root 且群組 / 其他人不可寫(先 sudo chown root:root、chmod 644)" >&2; exit 1 ;; esac
NAS_PKI_ENV=prod sh "$H" "$@"
