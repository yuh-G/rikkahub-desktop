// Prevents additional console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    rikkahub_lib::prepare_platform_environment();
    rikkahub_lib::run()
}
