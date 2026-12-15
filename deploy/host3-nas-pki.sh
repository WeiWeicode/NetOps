#!/bin/sh
# 主機 3(正式區 WSL)群暉 NAS Syslog 專用 TLS PKI(NS-5;ARCHITECTURE D53、docs/NAS-SYSLOG-PLAN.md §2.1 / §7.3):
# 本人以 root 執行(與 host2-nas-pki.sh 放在同一個目錄,兩支腳本皆須 root:root、644)。
#   sudo sh host3-nas-pki.sh init                       建正式區專用 CA(SAN IP:10.10.130.122)並匯出 nas-ca.crt 供 DSM 匯入
#   sudo sh host3-nas-pki.sh server [--renew]           簽正式區接收端 server.crt / server.key
#   sudo sh host3-nas-pki.sh import-server <CERT檔>     匯入既有憑證與私鑰(私鑰隱藏輸入)
#   sudo sh host3-nas-pki.sh import-mirror-ca <CA檔>    匯入主機 2 測試區 nas-ca.crt 供正式區轉送驗證
#   sudo sh host3-nas-pki.sh status                     列出憑證到期日與指紋
set -eu
ENV_FILE=/srv/giganexus/deploy/netops.env
[ "$(id -u)" = 0 ] || { echo "請用 sudo 執行" >&2; exit 1; }
grep -qx 'GW_ENV=prod' "$ENV_FILE" 2>/dev/null || { echo "$ENV_FILE 不是正式區設定(先執行 host3-set-secrets.sh)" >&2; exit 1; }
H="$(dirname "$0")/host2-nas-pki.sh"
[ -f "$H" ] || { echo "找不到 $H(與本腳本放在同一個目錄)" >&2; exit 1; }
# 以 root 執行同目錄腳本:腳本須屬於 root、群組與其他人不可寫(比照 host3-set-ad-secrets.sh)
case "$(stat -c '%u %A' "$H")" in "0 -"????"-"??"-"*) ;; *) echo "$H 要屬於 root 且群組 / 其他人不可寫(先 sudo chown root:root、chmod 644)" >&2; exit 1 ;; esac
NAS_PKI_ENV=prod sh "$H" "$@"
