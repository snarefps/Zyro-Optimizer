use crate::ctx::{ctx, emit, is_admin};
use crate::model::Res;
use crate::registry::{self, Raw};
use crate::scheduler::notify;
use crate::sysutil::{service_running, start_service, stop_service};
use crate::util::{now_ms, ps_arg, run_ps_json, run_ps_timeout};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

static WARNED: AtomicBool = AtomicBool::new(false);
static WARNED_FULL: AtomicBool = AtomicBool::new(false);

const POLICY_KEY: &str = r"HKLM\SOFTWARE\Policies\Microsoft\Windows Defender";
const POLICY_VALUE: &str = "DisableAntiSpyware";

const STATUS: &str = r#"
$s = Get-MpComputerStatus -ErrorAction Stop
$others = @(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction SilentlyContinue | Where-Object { $_.displayName -notmatch 'Defender' } | ForEach-Object { [string]$_.displayName })
[pscustomobject]@{ engine = [bool]$s.AMServiceEnabled; antivirus = [bool]$s.AntivirusEnabled; realtime = [bool]$s.RealTimeProtectionEnabled; tamper = [bool]$s.IsTamperProtected; others = $others }
"#;

fn read() -> Res<Value> {
    run_ps_json(STATUS, Duration::from_secs(40))?.into_iter().next().ok_or_else(|| "Windows Security did not answer".to_string())
}

fn set_realtime(off: bool) -> Res<()> {
    let flag = if off { "$true" } else { "$false" };
    run_ps_timeout(&format!("Set-MpPreference -DisableRealtimeMonitoring {flag} -ErrorAction Stop"), Duration::from_secs(40)).map(|_| ())
}

fn policy_disabled() -> bool {
    registry::read(POLICY_KEY, POLICY_VALUE).and_then(|v| v.as_dword()) == Some(1)
}

fn other_av_present() -> Option<bool> {
    read().ok().map(|v| v["others"].as_array().map(|a| !a.is_empty()).unwrap_or(false))
}

fn clear_state() {
    ctx().update_settings(|s| {
        s.defender_off = false;
        s.defender_until = 0;
    });
}

fn clear_full_state() {
    ctx().update_settings(|s| {
        s.defender_full_off = false;
        s.defender_full_until = 0;
    });
}

pub fn status() -> Res<Value> {
    let mut v = read().unwrap_or_else(|_| json!({ "engine": false, "antivirus": false, "realtime": false, "tamper": false, "others": [] }));
    let s = ctx().settings();
    let full = policy_disabled();
    v["admin"] = json!(is_admin());
    v["otherAv"] = json!(v["others"].as_array().map(|a| !a.is_empty()).unwrap_or(false));
    v["byZyro"] = json!(s.defender_off && v["realtime"] == false && !full);
    v["until"] = json!(if s.defender_off { s.defender_until } else { 0 });
    v["fullOff"] = json!(full);
    v["serviceRunning"] = json!(service_running("WinDefend"));
    v["byZyroFull"] = json!(s.defender_full_off && full);
    v["untilFull"] = json!(if s.defender_full_off { s.defender_full_until } else { 0 });
    if s.defender_off && v["realtime"] == true {
        clear_state();
        v["byZyro"] = json!(false);
        v["until"] = json!(0);
    }
    if s.defender_full_off && !full {
        clear_full_state();
        v["byZyroFull"] = json!(false);
        v["untilFull"] = json!(0);
    }
    Ok(v)
}

pub fn disable(minutes: u64) -> Res<Value> {
    if !is_admin() {
        return Ok(json!({ "ok": false, "code": "admin", "reason": "Restart Zyro as administrator first" }));
    }
    let before = read()?;
    if before["tamper"] == true {
        return Ok(json!({ "ok": false, "code": "tamper", "reason": "Tamper Protection is on, so Windows refuses the change. Turn it off in Windows Security first" }));
    }
    if before["realtime"] == false {
        return Ok(json!({ "ok": false, "code": "already", "reason": "Real-time protection is already off" }));
    }
    if let Err(e) = set_realtime(true) {
        return Ok(json!({ "ok": false, "code": "failed", "reason": format!("Windows did not accept the change: {e}") }));
    }
    let after = read()?;
    if after["realtime"] == true {
        return Ok(json!({ "ok": false, "code": "tamper", "reason": "Windows kept real-time protection on. Tamper Protection or a policy is blocking the change" }));
    }
    let until = if minutes > 0 { now_ms() + minutes * 60_000 } else { 0 };
    ctx().update_settings(|s| {
        s.defender_off = true;
        s.defender_until = until;
    });
    let label = if minutes > 0 { format!("Turned off Windows Defender real-time protection for {minutes} minutes") } else { "Turned off Windows Defender real-time protection".to_string() };
    ctx().log_add("system", &label, "none", None);
    emit("defender:changed", json!({ "off": true }));
    Ok(json!({ "ok": true, "until": until }))
}

pub fn enable() -> Res<Value> {
    if !is_admin() {
        return Ok(json!({ "ok": false, "code": "admin", "reason": "Restart Zyro as administrator first" }));
    }
    if let Err(e) = set_realtime(false) {
        return Ok(json!({ "ok": false, "code": "failed", "reason": format!("Windows did not accept the change: {e}") }));
    }
    let after = read()?;
    if after["realtime"] != true {
        return Ok(json!({ "ok": false, "code": "failed", "reason": "Windows still reports real-time protection as off. Open Windows Security and turn it on there" }));
    }
    let was = ctx().settings().defender_off;
    clear_state();
    WARNED.store(false, Ordering::Relaxed);
    if was {
        ctx().log_add("system", "Turned Windows Defender real-time protection back on", "none", None);
    }
    emit("defender:changed", json!({ "off": false }));
    Ok(json!({ "ok": true }))
}

pub fn open_security() -> Res<Value> {
    let _ = std::process::Command::new("explorer.exe").arg("windowsdefender://threatsettings").spawn();
    Ok(json!({ "ok": true }))
}

pub fn disable_full(minutes: u64) -> Res<Value> {
    if !is_admin() {
        return Ok(json!({ "ok": false, "code": "admin", "reason": "Restart Zyro as administrator first" }));
    }
    if policy_disabled() {
        return Ok(json!({ "ok": false, "code": "already", "reason": "Windows Defender is already fully off" }));
    }
    let other_av = other_av_present();
    if let Ok(before) = read() {
        if before["tamper"] == true {
            return Ok(json!({ "ok": false, "code": "tamper", "reason": "Tamper Protection is on, so Windows refuses the change. Turn it off in Windows Security first" }));
        }
    }
    if let Err(e) = registry::write(POLICY_KEY, POLICY_VALUE, &Raw::dword(1)) {
        return Ok(json!({ "ok": false, "code": "failed", "reason": format!("Windows did not accept the change: {e}") }));
    }
    if !policy_disabled() {
        return Ok(json!({ "ok": false, "code": "tamper", "reason": "Windows reset the setting right away. Tamper Protection or a policy is blocking the change" }));
    }
    stop_service("WinDefend");
    stop_service("WdNisSvc");
    let until = if minutes > 0 { now_ms() + minutes * 60_000 } else { 0 };
    ctx().update_settings(|s| {
        s.defender_full_off = true;
        s.defender_full_until = until;
    });
    let label = if minutes > 0 { format!("Turned off Windows Defender entirely for {minutes} minutes") } else { "Turned off Windows Defender entirely".to_string() };
    ctx().log_add("system", &label, "none", None);
    WARNED_FULL.store(false, Ordering::Relaxed);
    emit("defender:changed", json!({ "fullOff": true }));
    let restart_needed = service_running("WinDefend");
    Ok(json!({ "ok": true, "until": until, "restartNeeded": restart_needed, "otherAv": other_av.unwrap_or(false) }))
}

pub fn enable_full() -> Res<Value> {
    if !is_admin() {
        return Ok(json!({ "ok": false, "code": "admin", "reason": "Restart Zyro as administrator first" }));
    }
    let had_policy = policy_disabled();
    if had_policy {
        if let Err(e) = registry::delete_value(POLICY_KEY, POLICY_VALUE) {
            return Ok(json!({ "ok": false, "code": "failed", "reason": format!("Windows did not accept the change: {e}") }));
        }
    }
    if policy_disabled() {
        return Ok(json!({ "ok": false, "code": "failed", "reason": "Windows still reports Windows Defender as off. Open Windows Security and turn it on there" }));
    }
    start_service("WinDefend");
    let was = ctx().settings().defender_full_off;
    clear_full_state();
    WARNED_FULL.store(false, Ordering::Relaxed);
    if was {
        ctx().log_add("system", "Turned Windows Defender back on", "none", None);
    }
    emit("defender:changed", json!({ "fullOff": false }));
    let running = service_running("WinDefend");
    Ok(json!({ "ok": true, "restartNeeded": !running }))
}

pub fn exclusions() -> Res<Value> {
    let rows = run_ps_json("@((Get-MpPreference).ExclusionPath)", Duration::from_secs(20))?;
    Ok(json!(rows.into_iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>()))
}

pub fn add_exclusion(path: String) -> Res<Value> {
    if !is_admin() {
        return Ok(json!({ "ok": false, "code": "admin", "reason": "Restart Zyro as administrator first" }));
    }
    if !std::path::Path::new(&path).exists() {
        return Ok(json!({ "ok": false, "code": "missing", "reason": "That folder or file was not found" }));
    }
    let script = format!("{}Add-MpPreference -ExclusionPath $a.p -ErrorAction Stop", ps_arg(&json!({ "p": path })));
    if let Err(e) = run_ps_timeout(&script, Duration::from_secs(20)) {
        return Ok(json!({ "ok": false, "code": "failed", "reason": format!("Windows did not accept the change: {e}") }));
    }
    ctx().log_add("system", &format!("Excluded {path} from Windows Defender scanning"), "none", None);
    Ok(json!({ "ok": true }))
}

pub fn remove_exclusion(path: String) -> Res<Value> {
    if !is_admin() {
        return Ok(json!({ "ok": false, "code": "admin", "reason": "Restart Zyro as administrator first" }));
    }
    let script = format!("{}Remove-MpPreference -ExclusionPath $a.p -ErrorAction Stop", ps_arg(&json!({ "p": path.clone() })));
    if let Err(e) = run_ps_timeout(&script, Duration::from_secs(20)) {
        return Ok(json!({ "ok": false, "code": "failed", "reason": format!("Windows did not accept the change: {e}") }));
    }
    ctx().log_add("system", &format!("Removed the Windows Defender exclusion for {path}"), "none", None);
    Ok(json!({ "ok": true }))
}

pub fn check() {
    let s = ctx().settings();
    if s.defender_off {
        if s.defender_until != 0 && now_ms() >= s.defender_until {
            match enable() {
                Ok(r) if r["ok"] == true => notify("Windows Defender real-time protection is back on"),
                _ => {
                    if !WARNED.swap(true, Ordering::Relaxed) {
                        notify("Zyro could not turn Windows Defender back on. Open Zyro as administrator to do it");
                    }
                }
            }
        } else if let Ok(v) = read() {
            if v["realtime"] == true {
                clear_state();
                notify("Windows turned Microsoft Defender's real-time protection back on by itself");
                emit("defender:changed", json!({ "off": false }));
            }
        }
    }
    if s.defender_full_off {
        if s.defender_full_until != 0 && now_ms() >= s.defender_full_until {
            match enable_full() {
                Ok(r) if r["ok"] == true => notify("Windows Defender is back on"),
                _ => {
                    if !WARNED_FULL.swap(true, Ordering::Relaxed) {
                        notify("Zyro could not turn Windows Defender back on. Open Zyro as administrator to do it");
                    }
                }
            }
        } else if !policy_disabled() {
            clear_full_state();
            let msg = match other_av_present() {
                Some(false) => "Windows turned Microsoft Defender back on by itself. It does this whenever no other antivirus is installed, so the PC is never left unprotected",
                _ => "Windows turned Microsoft Defender back on by itself",
            };
            notify(msg);
            emit("defender:changed", json!({ "fullOff": false }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_fields() {
        let v = read().unwrap();
        for k in ["engine", "antivirus", "realtime", "tamper"] {
            assert!(v[k].is_boolean(), "{k}: {v}");
        }
    }

    #[test]
    fn needs_admin_to_change() {
        if !is_admin() {
            assert_eq!(disable(0).unwrap()["code"], "admin");
            assert_eq!(enable().unwrap()["code"], "admin");
            assert_eq!(disable_full(0).unwrap()["code"], "admin");
            assert_eq!(enable_full().unwrap()["code"], "admin");
            assert_eq!(add_exclusion("C:\\does-not-exist-zyro".into()).unwrap()["code"], "admin");
            assert_eq!(remove_exclusion("C:\\does-not-exist-zyro".into()).unwrap()["code"], "admin");
        }
    }

    #[test]
    fn exclusions_come_back_as_a_list() {
        assert!(exclusions().unwrap().is_array());
    }

    #[test]
    fn policy_flag_is_readable() {
        let _ = policy_disabled();
    }
}
