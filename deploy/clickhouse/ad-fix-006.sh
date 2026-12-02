#!/bin/sh
# migrations/006 的一次性資料修正(AC-01、AC-11;2026-12-02):寫入動作,**由需求方執行**(測試區主機 2、正式區主機 3 各一次)。
#   sh deploy/clickhouse/ad-fix-006.sh <ClickHouse 容器名稱> [check|apply] [netops-ingest 容器名稱]
#   例:sh deploy/clickhouse/ad-fix-006.sh giganexus-netops-test-netops-clickhouse-1 check
# check(預設,唯讀):列出要補的筆數與彙總表 / 原始表的最早時間。
# apply:執行 ad-fix-006.sql(補 4776 帳號 / 原因、4740 工作站;彙總表先備份成 ad_heat_*_bak006,再清空並從 ad_events 重建)。
#   netops-ingest 容器名稱省略時由 ClickHouse 容器名稱推出(netops-clickhouse → netops-ingest),推不出來時要第三個參數。
#   - 先套用 migrations/006(apply-schema.sh 或手動),並停止同一組的 netops-ingest 容器(本腳本會檢查;事件留在 Redis Stream)
#   - 彙總表比原始表早的時段(原始事件已過保留期限)重建後會消失,所以彙總表最早的時間早於原始表時拒絕執行
# 以容器內 default 帳號(只允許容器本機)執行,不需要密碼。
set -eu
C="${1:?用法:ad-fix-006.sh <容器名稱> [check|apply]}"
MODE="${2:-check}"
ING="${3:-$(echo "$C" | sed 's/netops-clickhouse/netops-ingest/')}"
case "$ING" in "" | *[!A-Za-z0-9_.-]*) echo "netops-ingest 容器名稱只能是英數、底線、點與 -" >&2; exit 2 ;; esac
case "$C" in "" | *[!A-Za-z0-9_.-]*) echo "容器名稱只能是英數、底線、點與 -" >&2; exit 2 ;; esac
case "$MODE" in check | apply) ;; *) echo "第二個參數只能是 check 或 apply" >&2; exit 2 ;; esac
DIR="$(dirname "$0")"
ck() { docker exec -i "$C" clickhouse-client --query "$1"; }

mv2=$(ck "SELECT count() FROM system.tables WHERE database = 'netops' AND name IN ('ad_heat_5m_mv2', 'ad_heat_1h_mv2', 'ad_heat_1d_mv2')")
old=$(ck "SELECT count() FROM system.tables WHERE database = 'netops' AND name IN ('ad_heat_5m_mv', 'ad_heat_1h_mv', 'ad_heat_1d_mv')")
echo "物化檢視:新(mv2)$mv2 / 3,舊(mv)$old"
echo "要補帳號 / 原因的 4776:$(ck "SELECT count() FROM netops.ad_events WHERE event_id = 4776 AND (account = '' OR reason = '')")"
echo "要補工作站的 4740:$(ck "SELECT count() FROM netops.ad_events WHERE event_id = 4740 AND workstation = ''")"
RAW_N=$(ck "SELECT count() FROM netops.ad_events")
RAW=$(ck "SELECT toUnixTimestamp(min(event_time)) FROM netops.ad_events")
echo "原始表 $RAW_N 筆,最早:$(ck "SELECT min(event_time) FROM netops.ad_events")"
for g in 5m 1h 1d; do echo "彙總表 ad_heat_$g 最早:$(ck "SELECT if(count() = 0, '(空)', toString(min(bucket))) FROM netops.ad_heat_$g")"; done
BAK=$(ck "SELECT count() FROM system.tables WHERE database = 'netops' AND name IN ('ad_heat_5m_bak006', 'ad_heat_1h_bak006', 'ad_heat_1d_bak006')")
echo "備份表 ad_heat_*_bak006:$BAK 個"
[ "$MODE" = apply ] || exit 0

[ "$mv2" = 3 ] && [ "$old" = 0 ] || { echo "請先套用 migrations/006(新物化檢視 3 個、舊的 0 個)" >&2; exit 1; }
[ "$RAW_N" -gt 0 ] && [ "$RAW" -gt 0 ] || { echo "原始表 ad_events 沒有資料,不重建(會把彙總表清空)" >&2; exit 1; }
[ "$BAK" = 0 ] || { echo "已有 ad_heat_*_bak006 備份表(上次執行留下的),確認內容並 DROP 後再執行" >&2; exit 1; }
# 每個粒度的格子對齊格子開始:比原始表最早事件早超過一格,表示那段原始事件已過保留期限,重建會遺失
for g in 5m:300 1h:3600 1d:86400; do
  HEAT=$(ck "SELECT if(count() = 0, 0, toUnixTimestamp(min(bucket))) FROM netops.ad_heat_${g%%:*}")
  if [ "$HEAT" -gt 0 ] && [ "$HEAT" -le $((RAW - ${g#*:})) ]; then
    echo "ad_heat_${g%%:*} 最早的時段早於原始表(原始事件已過保留期限),重建會遺失那段彙總,停止" >&2; exit 1
  fi
done
[ "$ING" != "$C" ] || { echo "推不出 netops-ingest 容器名稱,請用第三個參數指定" >&2; exit 2; }
docker inspect "$ING" >/dev/null 2>&1 || { echo "找不到 netops-ingest 容器 $ING,請用第三個參數指定" >&2; exit 2; }
if [ "$(docker inspect -f '{{.State.Running}}' "$ING")" = true ]; then
  echo "$ING 還在執行,請先 docker stop $ING(完成後再 docker start)" >&2; exit 1
fi
echo "執行 ad-fix-006.sql(4776 / 4740 補欄位、重建 ad_heat_*)…"
docker exec -i "$C" clickhouse-client --multiquery < "$DIR/ad-fix-006.sql"
echo "完成(原本的彙總在 ad_heat_*_bak006;驗證無誤後 DROP TABLE netops.ad_heat_5m_bak006 等三張)。驗證:"
echo "  帳號空白的 4776(無帳號的驗證失敗):$(ck "SELECT count() FROM netops.ad_events WHERE event_id = 4776 AND account = ''")"
echo "  原始表登入失敗 vs 彙總表 fail_logons(兩者應相同):$(ck "SELECT countIf(event_id IN (4625, 4771) OR (event_id = 4776 AND account != '')) FROM netops.ad_events") / $(ck "SELECT sum(fail_logons) FROM netops.ad_heat_5m")"
