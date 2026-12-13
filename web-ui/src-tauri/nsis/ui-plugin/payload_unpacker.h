#pragma once

#include "nsis_api.h"
#include "rkpk_format.h"
#include <atomic>
#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

namespace rk {

// Custom window messages posted/sent from NSIS's background install_thread to the UI main thread.
constexpr UINT kMsgUnpackWake  = WM_APP + 0x41;
constexpr UINT kMsgUnpackFlush = WM_APP + 0x42;

enum class UnpackPhase : int {
  Idle = 0,
  VerifyingSha256 = 1,
  CleaningStaleWebUi = 2,
  ExtractingFiles = 3,
};

struct UnpackSharedProgress {
  std::atomic<bool> active{false};
  std::atomic<bool> cancelRequested{false};
  std::atomic<int> phase{static_cast<int>(UnpackPhase::Idle)};
  std::atomic<uint64_t> doneBytes{0};
  std::atomic<uint64_t> totalBytes{1};

  std::mutex mtx;
  std::wstring currentRelPath;
  std::vector<std::wstring> pendingLogPaths;

  void Reset() {
    active.store(false, std::memory_order_relaxed);
    cancelRequested.store(false, std::memory_order_relaxed);
    phase.store(static_cast<int>(UnpackPhase::Idle), std::memory_order_relaxed);
    doneBytes.store(0, std::memory_order_relaxed);
    totalBytes.store(1, std::memory_order_relaxed);
    std::lock_guard<std::mutex> lock(mtx);
    currentRelPath.clear();
    pendingLogPaths.clear();
  }
};

// Called exclusively on the UI main thread (from TickStageAnimations at ~60Hz and on kMsgUnpackFlush).
void SyncUnpackProgressToUi(bool finalFlush, bool succeeded);

// Entry point for rikkahub_ui::ExtractPayload(exePath, instDir).
// Returns L"0" on success, L"ABORTED" on user cancellation, or a localized human-readable error message.
std::wstring ExecuteExtractPayload(const std::wstring& exePath,
                                   const std::wstring& instDir,
                                   bool preferChinese,
                                   extra_parameters* extra);

}  // namespace rk
