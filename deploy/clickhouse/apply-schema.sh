#!/bin/sh
# 建立 / 更新 netops-clickhouse 資料表(C1;CI deploy-api-test 在 netops-clickhouse 啟動後執行,可重複執行)
#   sh deploy/clickhouse/apply-schema.sh <test|prod> <容器名稱>
#   例:sh deploy/clickhouse/apply-schema.sh test giganexus-netops-test-netops-clickhouse-1
# 以容器內 default 帳號(只允許容器本機連線,deploy/clickhouse/users.d/default.xml)執行,不需要密碼。
# TTL 依部署區(手冊 §10.3、決策 CQ2 / CQ12):測試區除 ad_events(14 天)外都是 3 天;正式區 TRAFFIC 30 天、威脅類 90 天、App 彙總 13 個月、來源彙總 90 天。
# 熱力圖彙總(V-a,D34 / V1、X4):正式區 5 分鐘 1 年、每小時與每天 5 年;測試區 3 天。
# AD 事件(AD-1,D49 / AD7):ad_events 正式區 90 天、測試區 14 天(需求方 2026-12-01:AV-2 圖表驗收要看 7 天以上;彙總表仍 3 天);ad_heat_5m / 1h / 1d 同 PA 熱力圖(migrations/005)。
# GlobalProtect 逐筆(VP-1,需求方 2026-12-09 Q2):pa_globalprotect 正式區 1 年、測試區 3 天(migrations/007)。
# 群暉 NAS Syslog(NS-7,NQ1,docs/NAS-SYSLOG-PLAN.md §4.3):nas_events 正式區 90 天 / 測試區 3 天、nas_file_ops 30 天 / 2 天(需求方 2026-12-15 改 2 天,!333)、nas_file_5m 1 年 / 3 天、nas_heat_* 同熱力圖(migrations/008)。
set -eu
ENV="${1:?用法:apply-schema.sh <test|prod> <容器名稱>}"
CONTAINER="${2:?缺少容器名稱}"
case "$ENV" in
  test) T_TRAFFIC='3 DAY'; T_THREAT='3 DAY'; T_APP='3 DAY'; T_SRC='3 DAY'; T_H5='3 DAY'; T_H1='3 DAY'; T_HD='3 DAY'; T_AD='14 DAY'; T_GP='3 DAY'; T_NAS_EV='3 DAY'; T_NAS_FO='2 DAY'; T_NAS_F5='3 DAY' ;;
  prod) T_TRAFFIC='30 DAY'; T_THREAT='90 DAY'; T_APP='13 MONTH'; T_SRC='90 DAY'; T_H5='1 YEAR'; T_H1='5 YEAR'; T_HD='5 YEAR'; T_AD='90 DAY'; T_GP='1 YEAR'; T_NAS_EV='90 DAY'; T_NAS_FO='30 DAY'; T_NAS_F5='1 YEAR' ;;
  *) echo "部署區只能是 test 或 prod:$ENV" >&2; exit 2 ;;
esac
DIR="$(dirname "$0")"
ch() { docker exec -i "$CONTAINER" clickhouse-client "$@"; }

# TTL 佔位符代入(schema.sql 與 migrations/ 共用;AD-1 起 migrations/ 也可以用佔位符)
subst() {
  sed -e "s/{{TTL_TRAFFIC}}/$T_TRAFFIC/" -e "s/{{TTL_THREAT}}/$T_THREAT/" \
      -e "s/{{TTL_HOURLY_APP}}/$T_APP/" -e "s/{{TTL_HOURLY_SRC}}/$T_SRC/" -e "s/{{TTL_HEAT_5M}}/$T_H5/" -e "s/{{TTL_HEAT_1H}}/$T_H1/" -e "s/{{TTL_HEAT_1D}}/$T_HD/" \
      -e "s/{{TTL_AD_RAW}}/$T_AD/" -e "s/{{TTL_GP}}/$T_GP/" \
      -e "s/{{TTL_NAS_EVENTS}}/$T_NAS_EV/" -e "s/{{TTL_NAS_FILE_OPS}}/$T_NAS_FO/" -e "s/{{TTL_NAS_FILE_5M}}/$T_NAS_F5/" "$1"
}
subst "$DIR/schema.sql" | ch --multiquery

# 已建立的表改欄位(C2 起)與新增的表(C4、AD-1):migrations/*.sql 依檔名順序每次執行,每個檔都要可重複執行(IF NOT EXISTS 等)
for m in "$DIR"/migrations/*.sql; do
  [ -f "$m" ] || continue
  # 佔位符沒代入完就停(拼錯的佔位符會變成 SQL 語法錯誤,先給清楚的訊息)
  if subst "$m" | grep -q '{{'; then echo "migration 有未代入的佔位符:$(basename "$m")" >&2; exit 1; fi
  subst "$m" | ch --multiquery || { echo "migration 失敗:$(basename "$m")" >&2; exit 1; }
done

# 已存在的表:TTL 和部署區設定不同時才改(只改中繼資料,既有資料不重算:materialize_ttl_after_modify=0)
#   engine_full 裡的 TTL 寫成 toIntervalDay(3) / toIntervalMonth(13) / toIntervalYear(5)
modify() { # 表名 時間欄 "N DAY|N MONTH"
  n="${3% *}"; unit="${3#* }"
  case "$unit" in DAY) fn=toIntervalDay ;; MONTH) fn=toIntervalMonth ;; YEAR) fn=toIntervalYear ;; *) echo "不支援的 TTL 單位:$3" >&2; exit 2 ;; esac
  cur="$(ch --query "SELECT engine_full FROM system.tables WHERE database = 'netops' AND name = '$1'")"
  case "$cur" in *"$fn($n)"*) return 0 ;; esac
  echo "netops.$1 TTL → $3"
  ch --materialize_ttl_after_modify=0 --query "ALTER TABLE netops.$1 MODIFY TTL $2 + INTERVAL $3 DELETE"
}
modify pa_traffic_logs event_time "$T_TRAFFIC"
modify pa_threat_logs event_time "$T_THREAT"
modify pa_traffic_hourly_app hour "$T_APP"
modify pa_traffic_hourly_src hour "$T_SRC"
modify pa_heat_5m bucket "$T_H5"
modify pa_heat_1h bucket "$T_H1"
modify pa_heat_1d bucket "$T_HD"
modify ad_events event_time "$T_AD"
modify ad_heat_5m bucket "$T_H5"
modify ad_heat_1h bucket "$T_H1"
modify ad_heat_1d bucket "$T_HD"
modify pa_globalprotect event_time "$T_GP"
modify nas_events event_time "$T_NAS_EV"
modify nas_file_ops event_time "$T_NAS_FO"
modify nas_file_5m bucket "$T_NAS_F5"
modify nas_heat_5m bucket "$T_H5"
modify nas_heat_1h bucket "$T_H1"
modify nas_heat_1d bucket "$T_HD"

ch --query "SELECT name, total_rows, formatReadableSize(total_bytes) AS size, extract(engine_full, 'TTL [^S]*') AS ttl FROM system.tables WHERE database = 'netops' AND engine LIKE '%MergeTree' ORDER BY name FORMAT PrettyCompactMonoBlock"
