//! Windows 服務進入點與兩種模式的主迴圈(計畫 §3.1 service.rs、watchdog.rs;AD3)。
//!
//! - `--mode agent`:採集主迴圈(每秒一輪)+ 具名管道 + 每 60 秒反向看守 Watchdog(只在 Watchdog 是自動啟動卻停止時拉起;
//!   `-Pause` 把它改成手動,維護期間不會被拉起,M5)
//! - `--mode watchdog`:每 15 秒看守 Agent(Monitor 判斷,這裡執行 SCM 動作與上報)
//! - 設定錯誤時以非 0 結束代碼停止(安裝腳本設定 failureflag,SCM 失敗復原照樣重試)
//! - 停止(0.1.1,DC1 實測 0.1.0 停不下來):收到 Stop 立即回報 STOP_PENDING;Event Log 讀取每 0.5 秒檢查停止訊號。
//!   [`STOP_DEADLINE_MS`] 內主迴圈還沒結束(例:卡在 wevtapi 或 HTTP 呼叫)就回報 STOPPED(結束代碼 0,不觸發 SCM 失敗復原)後結束行程

use crate::agent::{Agent, AgentSettings, VERSION};
use crate::config::Config;
use crate::directory::{DirectorySettings, DirectoryShared, DirectorySync};
use crate::http::HttpTransport;
use crate::ldap::LdapDirectory;
use crate::outbox::Outbox;
use crate::status::{SharedStatus, iso_ms};
use crate::watchdog::{
    Action, Monitor, Observation, PIPE_TIMEOUT_MS, PROBE_INTERVAL_MS, StartOutcome, SvcState,
    restart_event,
};
use crate::winlog::WinEventLog;
use crate::{AGENT_SERVICE, WATCHDOG_SERVICE, logging, pipe, scm};
use serde_json::{Map, Value, json};
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use windows_service::service::{
    ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus, ServiceType,
};
use windows_service::service_control_handler::{
    self, ServiceControlHandlerResult, ServiceStatusHandle,
};
use windows_service::{define_windows_service, service_dispatcher};

static MODE: OnceLock<(String, PathBuf)> = OnceLock::new();
const REVERSE_WATCH_MS: i64 = 60_000;
/// 收到 Stop 後最多等主迴圈多久(毫秒);要小於 SCM 等待服務停止的時間(關機時預設 20 秒)
pub const STOP_DEADLINE_MS: u64 = 15_000;
/// 回報 STOP_PENDING 的 wait hint(毫秒):比期限多一點,SCM 不會先判定停止失敗
pub const STOP_WAIT_HINT_MS: u64 = STOP_DEADLINE_MS + 5_000;
// SCM 關機時等服務停止預設 20 秒;期限要在那之前
const _: () = assert!(STOP_DEADLINE_MS < 20_000 && STOP_WAIT_HINT_MS > STOP_DEADLINE_MS);

fn service_status(
    state: ServiceState,
    accept: ServiceControlAccept,
    exit: ServiceExitCode,
    checkpoint: u32,
    wait_hint_ms: u64,
) -> ServiceStatus {
    ServiceStatus {
        service_type: ServiceType::OWN_PROCESS,
        current_state: state,
        controls_accepted: accept,
        exit_code: exit,
        checkpoint,
        wait_hint: Duration::from_millis(wait_hint_ms),
        process_id: None,
    }
}

/// 停止期限:`deadline_ms` 內 `done` 沒設定就執行 `on_expire`(服務:回報 STOPPED 並結束行程)。
/// 回傳執行緒,測試用來等結果
fn spawn_stop_deadline(
    done: Arc<AtomicBool>,
    deadline_ms: u64,
    on_expire: impl FnOnce() + Send + 'static,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut left = deadline_ms;
        while left > 0 && !done.load(Ordering::SeqCst) {
            let d = left.min(200);
            std::thread::sleep(Duration::from_millis(d));
            left -= d;
        }
        if !done.load(Ordering::SeqCst) {
            on_expire();
        }
    })
}

/// 期限到:回報 STOPPED(結束代碼 0,SCM 不執行失敗復原)後結束行程。bookmarks.json、outbox 都是原子寫入,中途結束只會留下舊檔或新檔
fn expire_stop(handle: Arc<OnceLock<ServiceStatusHandle>>) {
    // 不寫日誌也不呼叫 logger().flush():兩者都要拿 FileLogger 的鎖,卡住的主執行緒持有時會停在這裡,
    // 連 STOPPED 與 TerminateProcess 都跑不到(審查 M1 / 資安複審 1)
    if let Some(h) = handle.get() {
        let _ = h.set_service_status(service_status(
            ServiceState::Stopped,
            ServiceControlAccept::empty(),
            ServiceExitCode::Win32(0),
            0,
            0,
        ));
    }
    // TerminateProcess:不跑 DLL_PROCESS_DETACH。卡住的執行緒可能持有 wevtapi / RPC 內部的鎖,
    // ExitProcess 會因此卡住,舊行程留著時新行程又被啟動(資安審查 M-2)
    // SAFETY:結束自己的行程
    unsafe {
        windows_sys::Win32::System::Threading::TerminateProcess(
            windows_sys::Win32::System::Threading::GetCurrentProcess(),
            0,
        )
    };
    std::process::exit(0);
}

fn report_stop_pending(h: &ServiceStatusHandle) {
    if let Err(e) = h.set_service_status(service_status(
        ServiceState::StopPending,
        ServiceControlAccept::empty(),
        ServiceExitCode::Win32(0),
        1,
        STOP_WAIT_HINT_MS,
    )) {
        log::warn!("回報 STOP_PENDING 失敗:{e}");
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 等 ms 毫秒,期間每 200 毫秒檢查一次停止訊號
fn sleep_unless_stopped(stop: &AtomicBool, ms: u64) {
    let mut left = ms;
    while left > 0 && !stop.load(Ordering::SeqCst) {
        let d = left.min(200);
        std::thread::sleep(Duration::from_millis(d));
        left -= d;
    }
}

define_windows_service!(ffi_service_main, service_main);

pub fn entry(mode: &str, config: PathBuf, console: bool) -> i32 {
    if console {
        let stop = Arc::new(AtomicBool::new(false));
        return run_mode(mode, &config, &stop, true);
    }
    let name = if mode == "agent" {
        AGENT_SERVICE
    } else {
        WATCHDOG_SERVICE
    };
    let _ = MODE.set((mode.to_string(), config));
    match service_dispatcher::start(name, ffi_service_main) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("必須由服務控制管理員啟動(前景執行請加 --console):{e}");
            1
        }
    }
}

fn service_main(_args: Vec<OsString>) {
    let Some((mode, config)) = MODE.get().cloned() else {
        return;
    };
    let name = if mode == "agent" {
        AGENT_SERVICE
    } else {
        WATCHDOG_SERVICE
    };
    let stop = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicBool::new(false));
    let cell: Arc<OnceLock<ServiceStatusHandle>> = Arc::new(OnceLock::new());
    let (s, d, hc) = (stop.clone(), done.clone(), cell.clone());
    let handler = move |c| match c {
        ServiceControl::Stop | ServiceControl::Shutdown => {
            // 第一次收到才回報 STOP_PENDING 並啟動期限;取消進行中的 EvtNext(Event Log 服務端掃大型 Log 時不受分段等待影響),
            // 主迴圈在讀取中也會在 0.5 秒內看到停止訊號
            if !s.swap(true, Ordering::SeqCst) {
                if let Some(h) = hc.get() {
                    report_stop_pending(h);
                }
                crate::winlog::cancel_active_read();
                let hc2 = hc.clone();
                spawn_stop_deadline(d.clone(), STOP_DEADLINE_MS, move || expire_stop(hc2));
            }
            ServiceControlHandlerResult::NoError
        }
        ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
        _ => ServiceControlHandlerResult::NotImplemented,
    };
    let Ok(h) = service_control_handler::register(name, handler) else {
        return;
    };
    let _ = h.set_service_status(service_status(
        ServiceState::Running,
        ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN,
        ServiceExitCode::Win32(0),
        0,
        0,
    ));
    // 先回報 Running 再存 handle:Stop 若在這之前到達(handler 拿不到 handle),這裡補報 STOP_PENDING,
    // 不會被 Running 蓋掉(審查 1);之後到達的由 handler 自己回報
    let _ = cell.set(h);
    if stop.load(Ordering::SeqCst) {
        report_stop_pending(&h);
    }
    let code = run_mode(&mode, &config, &stop, false);
    done.store(true, Ordering::SeqCst);
    let exit = if code == 0 {
        ServiceExitCode::Win32(0)
    } else {
        ServiceExitCode::ServiceSpecific(code as u32)
    };
    let _ = h.set_service_status(service_status(
        ServiceState::Stopped,
        ServiceControlAccept::empty(),
        exit,
        0,
        0,
    ));
}

fn run_mode(mode: &str, config: &std::path::Path, stop: &Arc<AtomicBool>, console: bool) -> i32 {
    let cfg = match Config::load(config) {
        Ok(c) => c,
        Err(e) => {
            // 設定讀不到時寫到預設日誌目錄(不含 Token)
            logging::init(
                &PathBuf::from(crate::config::DEFAULT_DATA_DIR).join("logs"),
                mode,
                console,
                "",
            );
            log::error!("設定錯誤,無法啟動:{e}");
            return 1;
        }
    };
    logging::init(&cfg.log_dir, mode, console, &cfg.token);
    if let Err(e) = std::fs::create_dir_all(&cfg.state_dir) {
        log::error!("無法建立 {}:{e}", cfg.state_dir.display());
        return 1;
    }
    log::info!(
        "netops-ad-agent {VERSION} 啟動(模式 {mode},computer {},server {})",
        cfg.computer,
        cfg.server_url
    );
    let code = if mode == "agent" {
        run_agent(&cfg, stop)
    } else {
        run_watchdog(&cfg, stop)
    };
    log::info!("netops-ad-agent 結束(模式 {mode})");
    log::logger().flush();
    code
}

fn svc_json(name: &str) -> Value {
    match scm::query(name) {
        Ok(i) => json!({ "serviceState": i.state.as_str(), "startType": i.start_type.as_str() }),
        Err(_) => json!({ "serviceState": "unknown" }),
    }
}

fn run_agent(cfg: &Config, stop: &Arc<AtomicBool>) -> i32 {
    let status = Arc::new(SharedStatus::new(now_ms()));
    pipe::spawn_server(status.clone(), VERSION);
    let sysinfo = Box::new(|| {
        let mut m = Map::new();
        m.insert("watchdogVersion".into(), json!(VERSION));
        m.insert("watchdog".into(), svc_json(WATCHDOG_SERVICE));
        m.insert(
            "agent".into(),
            json!({ "rssMb": scm::rss_mb(), "startType": svc_json(AGENT_SERVICE)["startType"] }),
        );
        m
    });
    let mut agent = match Agent::new(
        AgentSettings::from_config(cfg),
        WinEventLog::new().with_stop(stop.clone()),
        HttpTransport::new(&cfg.server_url, &cfg.token),
        status,
        now_ms(),
    ) {
        Ok(a) => a.with_sysinfo(sysinfo),
        Err(e) => {
            log::error!("{e}");
            return 1;
        }
    };
    // 目錄同步(AO-1):預設關閉;開啟時在獨立執行緒跑,出錯不影響事件收集
    if cfg.directory.enabled {
        let shared = Arc::new(DirectoryShared::default());
        spawn_directory(cfg, shared.clone(), stop.clone());
        agent = agent.with_directory(shared);
    } else if let Err(e) = crate::directory::remove_outbox(&cfg.state_dir) {
        // 關閉後不留未送出的目錄資料(含個資)
        log::warn!("{e}");
    }
    let mut next_reverse = now_ms() + REVERSE_WATCH_MS;
    while !stop.load(Ordering::SeqCst) {
        let now = now_ms();
        agent.step(now);
        if now >= next_reverse {
            next_reverse = now + REVERSE_WATCH_MS;
            reverse_watch();
        }
        sleep_unless_stopped(stop, 1_000);
    }
    0
}

/// 目錄同步執行緒(AO-1):自己的 LDAP 與 HTTP 連線;每秒一輪,停止訊號後結束(不等它,行程結束時一起結束)
fn spawn_directory(cfg: &Config, shared: Arc<DirectoryShared>, stop: Arc<AtomicBool>) {
    let settings = DirectorySettings::from_config(cfg);
    let transport = HttpTransport::new(&cfg.server_url, &cfg.token);
    log::info!(
        "目錄同步開啟(增量每 {} 分鐘,完整快照每天 {} 點,base_dn {})",
        cfg.directory.incremental_minutes,
        cfg.directory.full_hour,
        if cfg.directory.base_dn.is_empty() {
            "網域根"
        } else {
            &cfg.directory.base_dn
        }
    );
    let r = std::thread::Builder::new()
        .name("directory".into())
        .spawn(move || {
            let mut sync = DirectorySync::new(
                settings,
                LdapDirectory::new(stop.clone()),
                transport,
                shared,
                now_ms(),
            );
            while !stop.load(Ordering::SeqCst) {
                sync.step(now_ms());
                sleep_unless_stopped(&stop, 1_000);
            }
        });
    if let Err(e) = r {
        log::error!("無法啟動目錄同步執行緒:{e}(事件收集照常)");
    }
}

/// Agent 反向看守 Watchdog:自動啟動卻停止(當掉超過 SCM 復原次數等)時拉起;手動 / 停用(-Pause)不動
fn reverse_watch() {
    if scm::system_shutting_down() {
        return;
    }
    match scm::query(WATCHDOG_SERVICE) {
        Ok(i)
            if i.state == SvcState::Stopped && i.start_type == crate::watchdog::StartType::Auto =>
        {
            let r = scm::start(WATCHDOG_SERVICE);
            log::warn!("Watchdog 服務停止中(自動啟動),已嘗試啟動:{r:?}");
        }
        Ok(_) => {}
        Err(e) => log::warn!("{e}"),
    }
}

fn run_watchdog(cfg: &Config, stop: &Arc<AtomicBool>) -> i32 {
    use crate::agent::{HttpResult, Transport};
    let mut transport = HttpTransport::new(&cfg.server_url, &cfg.token);
    let mut outbox = Outbox::load(&cfg.state_dir);
    let mut monitor = Monitor::new(now_ms());
    let push = |outbox: &mut Outbox, ev: Value| {
        log::warn!("看守事件:{ev}");
        if let Err(e) = outbox.push(ev) {
            log::error!("{e}");
        }
    };
    while !stop.load(Ordering::SeqCst) {
        let now = now_ms();
        if scm::system_shutting_down() {
            sleep_unless_stopped(stop, PROBE_INTERVAL_MS as u64);
            continue;
        }
        let info = match scm::query(AGENT_SERVICE) {
            Ok(i) => i,
            Err(e) => {
                log::warn!("{e}");
                sleep_unless_stopped(stop, PROBE_INTERVAL_MS as u64);
                continue;
            }
        };
        let probe = match (info.state, info.pid) {
            (SvcState::Running, Some(pid)) => Some(pipe::request_status(
                pid,
                Duration::from_millis(PIPE_TIMEOUT_MS),
            )),
            _ => None,
        };
        if let Some(Err(e)) = &probe {
            log::warn!("Agent 狀態查詢失敗:{e}");
        }
        let obs = Observation {
            state: info.state,
            start_type: info.start_type,
            pid: info.pid,
            probe: probe.clone(),
        };
        let at = iso_ms(now);
        let mut acted = false;
        match monitor.decide(&obs, now) {
            Action::None => {}
            Action::Recover { set_auto, start } => {
                acted = true;
                if set_auto && let Err(e) = scm::set_auto_start(AGENT_SERVICE) {
                    log::error!("{e}");
                }
                if start {
                    let outcome = scm::start(AGENT_SERVICE);
                    let pid = if outcome.ok() {
                        scm::wait_running_pid(AGENT_SERVICE, None, Duration::from_secs(15))
                    } else {
                        None
                    };
                    let detail = format!(
                        "服務狀態 {}、啟動類型 {}",
                        info.state.as_str(),
                        info.start_type.as_str()
                    );
                    push(
                        &mut outbox,
                        restart_event("stopped", &detail, None, pid, &outcome, &at),
                    );
                    if monitor.record_restart(now, &outcome) {
                        push(
                            &mut outbox,
                            json!({ "type": "agent_start_failed", "source": "watchdog", "cause": "restart_storm", "cooldownMinutes": 10, "at": at }),
                        );
                    }
                } else {
                    push(
                        &mut outbox,
                        json!({ "type": "agent_service_stopped", "source": "watchdog", "cause": "start_type_changed", "startType": info.start_type.as_str(), "at": at }),
                    );
                }
            }
            Action::KillHung { pid, reason } => {
                acted = true;
                log::warn!("Agent 停止回應({reason}),結束行程 {pid} 後重啟");
                let outcome = match scm::terminate_service_process(AGENT_SERVICE, pid) {
                    Ok(()) => scm::start(AGENT_SERVICE),
                    Err(e) => StartOutcome::Failed(e),
                };
                let new_pid = if outcome.ok() {
                    scm::wait_running_pid(AGENT_SERVICE, Some(pid), Duration::from_secs(20))
                } else {
                    None
                };
                push(
                    &mut outbox,
                    restart_event("hung", &reason, Some(pid), new_pid, &outcome, &at),
                );
                if monitor.record_restart(now, &outcome) {
                    push(
                        &mut outbox,
                        json!({ "type": "agent_start_failed", "source": "watchdog", "cause": "restart_storm", "cooldownMinutes": 10, "at": at }),
                    );
                }
            }
        }
        let cooldown = monitor.in_cooldown(now);
        let agent_ok = !acted && !cooldown && matches!(probe, Some(Ok(_)));
        // Agent 正常時由 Agent 自己送心跳;Watchdog 只在有事件要報或 Agent 不正常時送(不蓋掉 Agent 的心跳內容)
        if !outbox.pending().is_empty()
            || (cooldown || (info.state != SvcState::Running && info.state != SvcState::Missing))
        {
            let n = outbox.pending().len().min(20);
            let body = json!({
                "computer": cfg.computer,
                "domain": cfg.domain,
                "reportedAt": at,
                "agentVersion": VERSION,
                "watchdogVersion": VERSION,
                "source": "watchdog",
                "agent": {
                    "pid": info.pid,
                    "serviceState": info.state.as_str(),
                    "startType": info.start_type.as_str(),
                    "statusOk": agent_ok,
                    "lastCollectTickAt": match &probe { Some(Ok(p)) => iso_ms(p.last_collect_tick_ms), _ => String::new() },
                    "restarts24h": monitor.recent_restarts(),
                    "cooldown": cooldown,
                },
                "watchdogEvents": &outbox.pending()[..n],
            });
            match transport.post("/ad/v1/heartbeat", &body) {
                HttpResult::Status { code: 200, .. } => {
                    if let Err(e) = outbox.ack(n) {
                        log::error!("{e}");
                    }
                }
                HttpResult::Status { code, .. } => log::warn!("Watchdog 上報失敗:HTTP {code}"),
                HttpResult::Failed(e) => log::warn!("Watchdog 上報失敗:{e}"),
            }
        }
        sleep_unless_stopped(stop, PROBE_INTERVAL_MS as u64);
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 期限內主迴圈結束就不執行期限動作() {
        let done = Arc::new(AtomicBool::new(false));
        let fired = Arc::new(AtomicBool::new(false));
        let f = fired.clone();
        let t = spawn_stop_deadline(done.clone(), 2_000, move || {
            f.store(true, Ordering::Relaxed)
        });
        std::thread::sleep(Duration::from_millis(300));
        done.store(true, Ordering::Relaxed);
        t.join().unwrap();
        assert!(!fired.load(Ordering::Relaxed));
    }

    #[test]
    fn 期限到主迴圈沒結束就執行期限動作() {
        let done = Arc::new(AtomicBool::new(false));
        let fired = Arc::new(AtomicBool::new(false));
        let f = fired.clone();
        let start = std::time::Instant::now();
        spawn_stop_deadline(done, 300, move || f.store(true, Ordering::Relaxed))
            .join()
            .unwrap();
        assert!(fired.load(Ordering::Relaxed));
        assert!(start.elapsed() >= Duration::from_millis(300));
    }
}
