//! Linux 原生桌面适配层：
//! 1. `/proc/self/exe` 原地热替换后的 `" (deleted)"` 后缀剥离（确保重启指向新落盘二进制）；
//! 2. WebKitGTK / Wayland / NVIDIA / VMware 渲染环境变量自适应配置（规避 DMABUF 白屏、VMware 合成异常与旧版 NVIDIA FD 泄漏）；
//! 3. `libayatana-appindicator3` / `libappindicator3` 动态库 `dlopen` 预探测与 D-Bus 会话总线可用性检测；
//! 4. 主窗口展示/托盘唤醒后的延迟焦点补偿与 WebKitGTK 输入区尺寸重协商（修复 Tauri #10746 点击失灵）。

use std::path::PathBuf;

/// Linux 内核在运行中可执行文件被 `rename(2)` 原子覆盖后，会将 `/proc/self/exe` 符号链接目标改为
/// `/path/to/rikkahub (deleted)`。剥离该后缀即可得到新版本可执行文件的真实落盘路径。
pub(crate) fn sanitize_executable_path(path: PathBuf) -> PathBuf {
    let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
        return path;
    };
    if let Some(clean_name) = file_name.strip_suffix(" (deleted)") {
        if !clean_name.is_empty() {
            return path.with_file_name(clean_name);
        }
    }
    path
}

/// Linux 系统级安装目录（`/opt/...`、`/usr/...`、`/nix/store/...` 或 `RIKKAHUB_PACKAGE_MANAGED=1`）归只读/root 所有，
/// 默认数据目录自动落入 `${XDG_DATA_HOME:-$HOME/.local/share}/rikkahub-desktop`，并无缝兼容早期社区包的 `rikkahub-pc` 数据目录。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn resolve_linux_system_data_dir(
    exe_dir: &std::path::Path,
    package_managed_env: Option<&str>,
    xdg_data_home: Option<&str>,
    home_dir: Option<&str>,
    path_exists: impl Fn(&std::path::Path) -> bool,
) -> Option<PathBuf> {
    let dir_str = exe_dir.to_string_lossy();
    let pkg_managed = package_managed_env.is_some_and(|v| {
        let t = v.trim();
        !t.is_empty() && t != "0"
    });
    let is_system_dir = pkg_managed
        || dir_str.starts_with("/opt/")
        || dir_str == "/opt"
        || dir_str.starts_with("/usr/")
        || dir_str == "/usr"
        || dir_str.starts_with("/nix/store/");
    if !is_system_dir {
        return None;
    }

    let base = xdg_data_home
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            home_dir
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|h| PathBuf::from(h).join(".local").join("share"))
        })?;

    let modern = base.join("rikkahub-desktop");
    if path_exists(&modern.join("state.json")) {
        return Some(modern);
    }
    let legacy_nested = base.join("rikkahub-pc").join("pc-data");
    if path_exists(&legacy_nested.join("state.json")) {
        return Some(legacy_nested);
    }
    let legacy_flat = base.join("rikkahub-pc");
    if path_exists(&legacy_flat.join("state.json")) {
        return Some(legacy_flat);
    }
    Some(modern)
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RenderGpuProfile {
    Unavailable,
    Vmware,
    Nvidia,
    HardwareReady,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WebkitEnvDecision {
    pub disable_dmabuf: bool,
    pub disable_compositing: bool,
    pub force_shm: bool,
}

/// 纯决策函数（跨平台单测覆盖）：根据运行时 WebKitGTK 版本、用户环境变量与 DRM 驱动类型推导最稳妥的渲染参数。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn decide_webkit_env(
    version: (u32, u32, u32),
    force_disable_gpu: bool,
    user_disable_dmabuf: Option<&str>,
    user_disable_compositing: Option<&str>,
    user_force_shm: Option<&str>,
    gpu: RenderGpuProfile,
) -> WebkitEnvDecision {
    let is_truthy = |val: Option<&str>| val.is_some_and(|s| !s.is_empty() && s != "0");

    // 显式关闭 GPU、用户已禁 DMABUF、无可用 DRI 渲染节点、或 WebKitGTK < 2.44.0(尚不支持 FORCE_SHM) → 软件渲染兜底
    if force_disable_gpu
        || is_truthy(user_disable_dmabuf)
        || version < (2, 44, 0)
        || gpu == RenderGpuProfile::Unavailable
    {
        return WebkitEnvDecision {
            disable_dmabuf: true,
            disable_compositing: true,
            force_shm: false,
        };
    }

    // NVIDIA 驱动在 WebKitGTK < 2.54.4 下存在 Wayland DMABUF 白屏及 EGL fence FD 泄漏(WebKit #81392)：
    // 除非用户显式设 WEBKIT_DISABLE_DMABUF_RENDERER=0 强开，默认回退非 DMABUF 渲染管线。
    if gpu == RenderGpuProfile::Nvidia
        && version < (2, 54, 4)
        && user_disable_dmabuf != Some("0")
    {
        return WebkitEnvDecision {
            disable_dmabuf: true,
            disable_compositing: is_truthy(user_disable_compositing),
            force_shm: false,
        };
    }

    // VMware 3D 加速(vmwgfx)在 WebKitGTK 加速合成下会黑屏/花屏(WebKit #278777)，仅关闭加速合成。
    if gpu == RenderGpuProfile::Vmware {
        return WebkitEnvDecision {
            disable_dmabuf: false,
            disable_compositing: true,
            force_shm: user_force_shm.is_none(),
        };
    }

    // 正常硬件加速环境(Intel / AMD / 新版 WebKitGTK + NVIDIA)：
    // 默认启用 WEBKIT_DMABUF_RENDERER_FORCE_SHM=1，保留 GPU 加速合成，同时用共享内存传输绕开跨驱动 GBM/DMA-BUF 导入失败。
    WebkitEnvDecision {
        disable_dmabuf: false,
        disable_compositing: is_truthy(user_disable_compositing),
        force_shm: user_force_shm.is_none(),
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use super::{decide_webkit_env, RenderGpuProfile};
    use std::{
        env,
        ffi::OsStr,
        fs::{self, OpenOptions},
        path::Path,
        sync::atomic::{AtomicBool, Ordering},
        thread,
        time::Duration,
    };

    const ENV_GDK_OVERRIDE: &str = "RIKKAHUB_GDK_BACKEND";
    const ENV_DISABLE_GPU: &str = "RIKKAHUB_DISABLE_GPU";
    const WEBKIT_DISABLE_DMABUF: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
    const WEBKIT_DISABLE_COMPOSITING: &str = "WEBKIT_DISABLE_COMPOSITING_MODE";
    const WEBKIT_FORCE_SHM: &str = "WEBKIT_DMABUF_RENDERER_FORCE_SHM";

    fn detect_gpu_profile(dri_dir: &Path, sysfs_drm_dir: &Path) -> RenderGpuProfile {
        let Ok(entries) = fs::read_dir(dri_dir) else {
            return RenderGpuProfile::Unavailable;
        };

        let mut found_accessible_node = false;
        let mut found_vmware = false;
        let mut found_nvidia = false;

        for entry in entries.flatten() {
            let name = entry.file_name();
            if !name.as_encoded_bytes().starts_with(b"renderD") {
                continue;
            }
            if OpenOptions::new()
                .read(true)
                .write(true)
                .open(entry.path())
                .is_err()
            {
                continue;
            }
            found_accessible_node = true;
            if let Ok(driver_link) = fs::read_link(sysfs_drm_dir.join(&name).join("device/driver"))
            {
                match driver_link.file_name().and_then(OsStr::to_str) {
                    Some("vmwgfx") => found_vmware = true,
                    Some("nvidia") => found_nvidia = true,
                    _ => {}
                }
            }
        }

        if !found_accessible_node {
            RenderGpuProfile::Unavailable
        } else if found_vmware {
            RenderGpuProfile::Vmware
        } else if found_nvidia {
            RenderGpuProfile::Nvidia
        } else {
            RenderGpuProfile::HardwareReady
        }
    }

    /// 在 GTK / WebKitGTK 初始化之前配置渲染与显示后端环境变量。
    pub(crate) fn configure_environment() {
        if let Ok(backend) = env::var(ENV_GDK_OVERRIDE) {
            let trimmed = backend.trim();
            if !trimmed.is_empty() {
                env::set_var("GDK_BACKEND", trimmed);
            }
        }

        // SAFETY: webkit_get_*_version 仅返回编译链接库静态版本号，不触发 GTK 初始化。
        let version = unsafe {
            (
                webkit2gtk::ffi::webkit_get_major_version(),
                webkit2gtk::ffi::webkit_get_minor_version(),
                webkit2gtk::ffi::webkit_get_micro_version(),
            )
        };

        let force_disable_gpu = env::var(ENV_DISABLE_GPU).ok().as_deref() == Some("1");
        let user_dmabuf = env::var(WEBKIT_DISABLE_DMABUF).ok();
        let user_compositing = env::var(WEBKIT_DISABLE_COMPOSITING).ok();
        let user_force_shm = env::var(WEBKIT_FORCE_SHM).ok();
        let gpu = detect_gpu_profile(Path::new("/dev/dri"), Path::new("/sys/class/drm"));

        let decision = decide_webkit_env(
            version,
            force_disable_gpu,
            user_dmabuf.as_deref(),
            user_compositing.as_deref(),
            user_force_shm.as_deref(),
            gpu,
        );

        if decision.disable_dmabuf && user_dmabuf.is_none() {
            env::set_var(WEBKIT_DISABLE_DMABUF, "1");
        }
        if decision.disable_compositing && user_compositing.is_none() {
            env::set_var(WEBKIT_DISABLE_COMPOSITING, "1");
        }
        if decision.force_shm && user_force_shm.is_none() {
            env::set_var(WEBKIT_FORCE_SHM, "1");
        }
    }

    /// 预探测系统是否安装了 AppIndicator 托盘共享库，避免 `libappindicator-sys` 内部 `dlopen` 失败直接 `panic!`。
    pub(crate) fn has_appindicator_library() -> bool {
        const CANDIDATES: [&std::ffi::CStr; 4] = [
            c"libayatana-appindicator3.so.1",
            c"libappindicator3.so.1",
            c"libayatana-appindicator3.so",
            c"libappindicator3.so",
        ];
        for soname in CANDIDATES {
            // SAFETY: soname 为静态 NUL 结尾 C 字符串，探测成功后立即 dlclose 释放引用计数。
            unsafe {
                let handle = libc::dlopen(soname.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
                if !handle.is_null() {
                    libc::dlclose(handle);
                    return true;
                }
            }
        }
        false
    }

    /// 检测当前会话是否存在可用的 D-Bus Session Bus（防止极简无 D-Bus 的 X11/VNC 环境下 single-instance 插件 unwrap 崩溃）。
    pub(crate) fn has_session_dbus() -> bool {
        if env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some_and(|v| !v.is_empty()) {
            return true;
        }
        if let Some(runtime_dir) = env::var_os("XDG_RUNTIME_DIR") {
            if Path::new(&runtime_dir).join("bus").exists() {
                return true;
            }
        }
        false
    }

    static NUDGE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

    /// 主窗口从隐藏态 `show()` 或托盘恢复后，在 GTK 完成 realize/map 后补做一次焦点对账与 WebView 输入区刷新。
    pub(crate) fn nudge_window(window: &tauri::WebviewWindow) {
        if NUDGE_IN_FLIGHT
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let win = window.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(180));
            if win.is_visible().unwrap_or(false) {
                if !win.is_focused().unwrap_or(false) {
                    let _ = win.set_focus();
                }
                let _ = win.with_webview(|webview| {
                    use gtk::prelude::WidgetExt;
                    webview.inner().queue_resize();
                });
            }
            NUDGE_IN_FLIGHT.store(false, Ordering::SeqCst);
        });
    }
}

#[cfg(target_os = "linux")]
pub(crate) use imp::{
    configure_environment, has_appindicator_library, has_session_dbus, nudge_window,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_linux_deleted_suffix_from_replaced_exe_path() {
        assert_eq!(
            sanitize_executable_path(PathBuf::from("/opt/rikkahub-app/rikkahub (deleted)")),
            PathBuf::from("/opt/rikkahub-app/rikkahub")
        );
        assert_eq!(
            sanitize_executable_path(PathBuf::from("/home/user/My Apps/rikkahub")),
            PathBuf::from("/home/user/My Apps/rikkahub")
        );
    }

    #[test]
    fn resolves_xdg_data_dir_for_system_managed_linux_installs_and_preserves_legacy_data() {
        // 便携目录(非 /opt /usr /nix/store)返回 None,继续走 exe 同级 pc-data
        assert_eq!(
            resolve_linux_system_data_dir(
                std::path::Path::new("/home/alice/rikkahub-app"),
                None,
                None,
                Some("/home/alice"),
                |_| false,
            ),
            None
        );
        // /opt 安装全新用户落入 ~/.local/share/rikkahub-desktop
        assert_eq!(
            resolve_linux_system_data_dir(
                std::path::Path::new("/opt/rikkahub-desktop"),
                None,
                None,
                Some("/home/alice"),
                |_| false,
            ),
            Some(PathBuf::from("/home/alice/.local/share/rikkahub-desktop"))
        );
        // 早期社区 AUR/deb 用户已有 rikkahub-pc 数据目录时自动沿用不丢数据
        assert_eq!(
            resolve_linux_system_data_dir(
                std::path::Path::new("/opt/rikkahub-desktop"),
                Some("1"),
                Some("/custom/xdg"),
                Some("/home/alice"),
                |p| p == std::path::Path::new("/custom/xdg/rikkahub-pc/state.json"),
            ),
            Some(PathBuf::from("/custom/xdg/rikkahub-pc"))
        );
    }

    #[test]
    fn webkit_env_matrix_handles_nvidia_vmware_software_and_accelerated() {
        // NVIDIA + WebKitGTK < 2.54.4 → 禁用 DMABUF 防白屏与 EGL fence FD 泄漏
        assert_eq!(
            decide_webkit_env((2, 48, 1), false, None, None, None, RenderGpuProfile::Nvidia),
            WebkitEnvDecision {
                disable_dmabuf: true,
                disable_compositing: false,
                force_shm: false,
            }
        );
        // NVIDIA + WebKitGTK >= 2.54.4 → 走 FORCE_SHM 硬件加速
        assert_eq!(
            decide_webkit_env((2, 54, 4), false, None, None, None, RenderGpuProfile::Nvidia),
            WebkitEnvDecision {
                disable_dmabuf: false,
                disable_compositing: false,
                force_shm: true,
            }
        );
        // VMware vmwgfx → 禁用 compositing，保留 FORCE_SHM
        assert_eq!(
            decide_webkit_env((2, 46, 0), false, None, None, None, RenderGpuProfile::Vmware),
            WebkitEnvDecision {
                disable_dmabuf: false,
                disable_compositing: true,
                force_shm: true,
            }
        );
        // Intel/AMD 正常环境 (Ubuntu 24.04 WebKitGTK 2.44+) → 启用 FORCE_SHM 保留硬件加速
        assert_eq!(
            decide_webkit_env(
                (2, 44, 2),
                false,
                None,
                None,
                None,
                RenderGpuProfile::HardwareReady
            ),
            WebkitEnvDecision {
                disable_dmabuf: false,
                disable_compositing: false,
                force_shm: true,
            }
        );
        // 用户显式预设 WEBKIT_DMABUF_RENDERER_FORCE_SHM=0 时尊重用户设置
        assert_eq!(
            decide_webkit_env(
                (2, 46, 0),
                false,
                None,
                None,
                Some("0"),
                RenderGpuProfile::HardwareReady
            ),
            WebkitEnvDecision {
                disable_dmabuf: false,
                disable_compositing: false,
                force_shm: false,
            }
        );
        // 无 DRI 节点或 RIKKAHUB_DISABLE_GPU=1 → 全软件回退
        assert_eq!(
            decide_webkit_env(
                (2, 54, 4),
                false,
                None,
                None,
                None,
                RenderGpuProfile::Unavailable
            ),
            WebkitEnvDecision {
                disable_dmabuf: true,
                disable_compositing: true,
                force_shm: false,
            }
        );
        assert_eq!(
            decide_webkit_env(
                (2, 54, 4),
                true,
                None,
                None,
                None,
                RenderGpuProfile::HardwareReady
            ),
            WebkitEnvDecision {
                disable_dmabuf: true,
                disable_compositing: true,
                force_shm: false,
            }
        );
    }
}
