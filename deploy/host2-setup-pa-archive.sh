#!/bin/sh
# 主機 2(測試區 WSL) / 主機 3(正式區 WSL)準備冷歸檔目錄(C4 / AD-1 / NS-7):本人以 sudo 執行。
#   在主機 WSL:
#     sudo sh deploy/host2-setup-pa-archive.sh        (PA:NAS pa-archive)
#     sudo sh deploy/host2-setup-pa-archive.sh ad     (AD 事件:NAS ad-archive,AD-1;docs/AD-AGENT-PLAN.md AD7)
#     sudo sh deploy/host2-setup-pa-archive.sh nas    (群暉 NAS Syslog:本機主要一份 + NAS 副本一份,NS-7;NQ10)
#     sudo GW_ENV=prod sh deploy/host2-setup-pa-archive.sh nas  (正式區主機 3 用)
# 沿用附件服務的 NAS 掛載(//10.10.130.31/docker-folder → /mnt/nas-docker,cifs uid / gid 1000、檔案 0640、目錄 0750;
# giga-file-service file-api/deploy/host2-mount-nas.sh 建立),本腳本不經手 NAS 帳密、不改掛載。產生:
#   pa / ad:
#     /mnt/nas-docker/giga-netops/<env>/<kind>-archive                      歸檔目錄(netops-ingest 以 uid 1000 寫入)
#     /mnt/nas-docker/giga-netops/<env>/<kind>-archive/.giga-netops-archive 標記檔(看到才寫,避免 NAS 未掛載時寫進本機空目錄)
#   nas(NQ10:被監控的 NAS 就是 10.10.130.31,因此本機 WSL 資料目錄為主要一份,NAS 為副本一份):
#     [需 root] /srv/giga-netops/<env>/nas-archive                          本機主要歸檔目錄(uid 1000:1000、0750,ClickHouse 群組 1000 可讀)
#     [需 root] /srv/giga-netops/<env>/nas-archive/.giga-netops-archive     本機標記檔(uid 1000:1000、0640)
#     /mnt/nas-docker/giga-netops/<env>/nas-archive                         NAS 副本目錄(可選 --local-only 略過)
#     /mnt/nas-docker/giga-netops/<env>/nas-archive/.giga-netops-archive    NAS 標記檔(不存在時 NAS 副本標記 nas-missing,不影響本機主要一份)
# netops-clickhouse(uid 101)以群組 1000 唯讀讀取(docker-compose.yml 的 group_add),不需要改 NAS 權限。
# 完成後重建兩個容器才看得到(CI 部署每次都會重建;手動見最後的提示)。
set -eu
MNT=/mnt/nas-docker
ENV_NAME=${GW_ENV:-test}
case "$ENV_NAME" in test|prod) ;; *) echo "GW_ENV 只能是 test / prod:$ENV_NAME" >&2; exit 2 ;; esac
KIND=${1:-pa}
case "$KIND" in pa|ad|nas) ;; *) echo "種類只能是 pa、ad 或 nas:$KIND" >&2; exit 2 ;; esac
LOCAL_ONLY=0
if [ "${2:-}" = "--local-only" ]; then
  if [ "$KIND" != nas ]; then echo "--local-only 只適用 nas" >&2; exit 2; fi
  LOCAL_ONLY=1
fi

U1000="$(getent passwd 1000 | cut -d: -f1)"
[ -n "$U1000" ] || { echo "找不到 uid 1000 的使用者(netops-ingest 以 uid 1000 寫入)" >&2; exit 1; }

setup_nas_mount_dir() {
  TARGET_DIR="$1"
  mountpoint -q "$MNT" || { echo "$MNT 沒有掛載 NAS:先執行 giga-file-service 的 file-api/deploy/host2-mount-nas.sh(或 sudo mount $MNT)" >&2; exit 1; }
  df -h "$MNT" | tail -n 1
  # 不跟隨 symlink:目錄或標記檔是 symlink 時停止(資安審查 L6)
  for p in "$MNT/giga-netops" "$MNT/giga-netops/$ENV_NAME" "$TARGET_DIR" "$TARGET_DIR/.giga-netops-archive"; do
    [ ! -L "$p" ] || { echo "$p 是 symlink,停止" >&2; exit 1; }
  done
  mkdir -p "$TARGET_DIR"
  touch "$TARGET_DIR/.giga-netops-archive"
  # 寫入測試(建立後刪除),確認 netops-ingest 使用的 uid 1000 可寫
  su -s /bin/sh -c "touch '$TARGET_DIR/.write-test' && rm '$TARGET_DIR/.write-test'" "$U1000" \
    && echo "uid 1000 可寫入 $TARGET_DIR" || { echo "uid 1000 無法寫入 $TARGET_DIR(檢查 NAS 帳號權限)" >&2; exit 1; }
  # 群組讀取:ClickHouse(uid 101、群組 1000)要能進目錄、讀檔
  G="$(stat -c '%g %A' "$TARGET_DIR")"
  # 萬用字元 ? 不能放在引號內(引號內是字面字元,永遠比對不到);群組欄 = 第 5–7 個權限字元
  case "$G" in "1000 d"???r?x*) echo "群組 1000 可讀取目錄($G)" ;; *) echo "WARN 目錄群組或權限不是 1000 / r-x($G):netops-clickhouse 可能讀不到歸檔檔案" >&2 ;; esac
  ls -la "$TARGET_DIR"
}

if [ "$KIND" = nas ]; then
  # 1. 本機 WSL 主要一份(需 root 建立 /srv/giga-netops 與設定 1000:1000 擁有權)
  [ "$(id -u)" = 0 ] || { echo "建立本機 /srv/giga-netops/$ENV_NAME/nas-archive 需要 root(請以 sudo 執行)" >&2; exit 1; }
  LOCAL_BASE="/srv/giga-netops/$ENV_NAME"
  LOCAL_DIR="$LOCAL_BASE/nas-archive"
  for p in "/srv/giga-netops" "$LOCAL_BASE" "$LOCAL_DIR" "$LOCAL_DIR/.giga-netops-archive"; do
    [ ! -L "$p" ] || { echo "$p 是 symlink,停止" >&2; exit 1; }
  done
  mkdir -p "$LOCAL_DIR"
  chown 1000:1000 "$LOCAL_DIR"
  chmod 750 "$LOCAL_DIR"
  touch "$LOCAL_DIR/.giga-netops-archive"
  chown 1000:1000 "$LOCAL_DIR/.giga-netops-archive"
  chmod 640 "$LOCAL_DIR/.giga-netops-archive"
  su -s /bin/sh -c "touch '$LOCAL_DIR/.write-test' && rm '$LOCAL_DIR/.write-test'" "$U1000" \
    && echo "uid 1000 可寫入本機主要目錄 $LOCAL_DIR" || { echo "uid 1000 無法寫入 $LOCAL_DIR" >&2; exit 1; }
  G_LOCAL="$(stat -c '%g %A' "$LOCAL_DIR")"
  case "$G_LOCAL" in "1000 d"???r?x*) echo "群組 1000 可讀取本機主要目錄($G_LOCAL)" ;; *) echo "WARN 本機目錄群組或權限異常($G_LOCAL)" >&2 ;; esac
  ls -la "$LOCAL_DIR"

  # 2. NAS 副本一份(NQ10:NAS 副本失敗不影響本機主要一份)
  NAS_DIR="$MNT/giga-netops/$ENV_NAME/nas-archive"
  if [ "$LOCAL_ONLY" = 1 ]; then
    echo "INFO 已指定 --local-only,略過 NAS 副本目錄 $NAS_DIR(啟用歸檔後心跳 nasArchiveNasCopyState 會顯示 nas-missing)"
  else
    setup_nas_mount_dir "$NAS_DIR"
  fi
  echo "完成。在 netops.env 設 NETOPS_NAS_ARCHIVE_ENABLED=1 後,重建 netops-clickhouse 與 netops-ingest:"
  echo "  docker compose --env-file /srv/giganexus/deploy/netops.env -f deploy/docker-compose.yml up -d --wait --force-recreate netops-clickhouse netops-ingest"
  echo "隔天 02:30 起 $LOCAL_DIR/<年>/ 與 $NAS_DIR/<年>/ 會出現 nas_events_<日期>.parquet、nas_file_ops_<日期>.parquet(僅敏感資料夾)與 .sha256;狀態看 netops:ingest:heartbeat 的 nasArchive* 欄位。"
  exit 0
fi

DIR="$MNT/giga-netops/$ENV_NAME/$KIND-archive"
setup_nas_mount_dir "$DIR"
echo "完成。之後的 develop 部署(CI)會重建 netops-ingest 與 netops-clickhouse;已部署時手動重建:"
echo "  docker compose --env-file /srv/giganexus/deploy/netops.env -f deploy/docker-compose.yml up -d --wait --force-recreate netops-clickhouse netops-ingest"
if [ "$KIND" = ad ]; then
  echo "隔天 02:30 起 $DIR/<年>/ 會出現 ad_events_<日期>.parquet 與 .sha256;狀態看 netops:ingest:heartbeat 的 adArchive* 欄位。"
else
  echo "隔天 02:30 起 $DIR/<年>/ 會出現 pa_traffic_<日期>.parquet、pa_threat_<日期>.parquet 與 .sha256;狀態看 netops:ingest:heartbeat 的 archive* 欄位。"
fi
