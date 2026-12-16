#include "payload_unpacker.h"
#include "state.h"
#include "third_party/zstddeclib.h"
#include <bcrypt.h>
#include <commctrl.h>
#include <algorithm>
#include <cstdio>
#include <cstring>
#include <unordered_set>

#pragma comment(lib, "bcrypt.lib")

#ifndef NT_SUCCESS
#define NT_SUCCESS(Status) (((NTSTATUS)(Status)) >= 0)
#endif

namespace rk {

namespace {

constexpr size_t kSha256ChunkBytes = 1024u * 1024u;      // 1 MB streaming preflight buffer
constexpr size_t kZstdInChunkBytes = 256u * 1024u;       // 256 KB compressed read buffer
constexpr size_t kZstdOutChunkBytes = 1024u * 1024u;     // 1 MB decompressed write buffer
constexpr int kFileOpenMaxRetries = 10;                  // 10 * 150ms = 1.5s lock backoff
constexpr DWORD kFileOpenRetrySliceMs = 30;
constexpr int kFileOpenRetrySlices = 5;                  // 5 * 30ms = 150ms per retry

struct ScopedHandle {
  HANDLE h = INVALID_HANDLE_VALUE;
  ScopedHandle() = default;
  explicit ScopedHandle(HANDLE handle) : h(handle) {}
  ~ScopedHandle() { Close(); }
  ScopedHandle(const ScopedHandle&) = delete;
  ScopedHandle& operator=(const ScopedHandle&) = delete;

  bool Valid() const { return h != nullptr && h != INVALID_HANDLE_VALUE; }
  void Close() {
    if (Valid()) {
      CloseHandle(h);
      h = INVALID_HANDLE_VALUE;
    }
  }
};

struct ScopedZstdDStream {
  ZSTD_DStream* s = nullptr;
  ScopedZstdDStream() : s(ZSTD_createDStream()) {}
  ~ScopedZstdDStream() {
    if (s) {
      ZSTD_freeDStream(s);
      s = nullptr;
    }
  }
  ScopedZstdDStream(const ScopedZstdDStream&) = delete;
  ScopedZstdDStream& operator=(const ScopedZstdDStream&) = delete;
};

struct ScopedBcryptSha256 {
  BCRYPT_ALG_HANDLE hAlg = nullptr;
  BCRYPT_HASH_HANDLE hHash = nullptr;
  std::vector<uint8_t> hashObject;

  ~ScopedBcryptSha256() {
    if (hHash) {
      BCryptDestroyHash(hHash);
      hHash = nullptr;
    }
    if (hAlg) {
      BCryptCloseAlgorithmProvider(hAlg, 0);
      hAlg = nullptr;
    }
  }

  bool Init() {
    if (!NT_SUCCESS(BCryptOpenAlgorithmProvider(&hAlg, BCRYPT_SHA256_ALGORITHM, nullptr, 0))) {
      return false;
    }
    DWORD objLen = 0;
    DWORD cbRes = 0;
    if (!NT_SUCCESS(BCryptGetProperty(hAlg, BCRYPT_OBJECT_LENGTH,
                                      reinterpret_cast<PUCHAR>(&objLen),
                                      sizeof(objLen), &cbRes, 0)) ||
        objLen == 0) {
      return false;
    }
    hashObject.resize(objLen);
    return NT_SUCCESS(BCryptCreateHash(hAlg, &hHash, hashObject.data(), objLen, nullptr, 0, 0));
  }
};

std::wstring PickMsg(bool zh, const WCHAR* zhStr, const WCHAR* enStr) {
  return std::wstring(zh ? zhStr : enStr);
}

std::wstring FormatWin32ErrMsg(bool zh, const WCHAR* zhPrefix, const WCHAR* enPrefix,
                               const std::wstring& target, DWORD errCode) {
  WCHAR codeBuf[32] = {};
  swprintf_s(codeBuf, L" (Win32 #%lu)", errCode);
  std::wstring msg = zh ? zhPrefix : enPrefix;
  msg += target;
  msg += codeBuf;
  return msg;
}

std::wstring CanonicalizeWin32Path(const std::wstring& rawPath) {
  if (rawPath.empty()) return rawPath;
  if (rawPath.rfind(L"\\\\?\\", 0) == 0) return rawPath;
  DWORD needed = GetFullPathNameW(rawPath.c_str(), 0, nullptr, nullptr);
  if (needed == 0) return rawPath;
  std::wstring buf(static_cast<size_t>(needed), L'\0');
  DWORD written = GetFullPathNameW(rawPath.c_str(), needed, buf.data(), nullptr);
  if (written == 0 || written >= needed) return rawPath;
  buf.resize(static_cast<size_t>(written));
  return buf;
}

std::wstring ToWin32LongPath(const std::wstring& absPath) {
  if (absPath.rfind(L"\\\\?\\", 0) == 0) return absPath;
  if (absPath.size() < 240) return absPath;
  if (absPath.rfind(L"\\\\", 0) == 0) {
    return L"\\\\?\\UNC\\" + absPath.substr(2);
  }
  return L"\\\\?\\" + absPath;
}

std::wstring TrimTrailingSlashes(const std::wstring& path) {
  std::wstring out = path;
  while (out.size() > 3 && (out.back() == L'\\' || out.back() == L'/')) {
    out.pop_back();
  }
  for (WCHAR& ch : out) {
    if (ch == L'/') ch = L'\\';
  }
  return out;
}

bool EndsWithCaseInsensitive(const std::wstring& str, const WCHAR* suffix) {
  size_t sLen = lstrlenW(suffix);
  if (str.size() < sLen) return false;
  return CompareStringOrdinal(str.c_str() + (str.size() - sLen), static_cast<int>(sLen),
                              suffix, static_cast<int>(sLen), TRUE) == CSTR_EQUAL;
}

bool ContainsSegmentCaseInsensitive(const std::wstring& path, const WCHAR* segName) {
  size_t start = 0;
  const int segLen = lstrlenW(segName);
  while (start < path.size()) {
    size_t sep = path.find(L'\\', start);
    size_t len = (sep == std::wstring::npos) ? (path.size() - start) : (sep - start);
    if (static_cast<int>(len) == segLen &&
        CompareStringOrdinal(path.c_str() + start, static_cast<int>(len),
                             segName, segLen, TRUE) == CSTR_EQUAL) {
      return true;
    }
    if (sep == std::wstring::npos) break;
    start = sep + 1;
  }
  return false;
}

bool ValidateAndNormalizeRelPath(const char* utf8Bytes, size_t utf8Len, std::wstring& outRelPath) {
  outRelPath.clear();
  if (!utf8Bytes || utf8Len == 0 || utf8Len > kRkpkMaxPathBytes) return false;

  int wLen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                                 utf8Bytes, static_cast<int>(utf8Len), nullptr, 0);
  if (wLen <= 0) return false;

  std::wstring rel(static_cast<size_t>(wLen), L'\0');
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
                          utf8Bytes, static_cast<int>(utf8Len), rel.data(), wLen) != wLen) {
    return false;
  }

  if (rel.front() == L'\\' || rel.front() == L'/' || rel.back() == L'\\' || rel.back() == L'/') {
    return false;
  }

  for (WCHAR& ch : rel) {
    if (ch < 0x20 || ch == 0x7f || ch == L':') return false;
    if (ch == L'/') ch = L'\\';
  }

  size_t pos = 0;
  while (pos < rel.size()) {
    size_t next = rel.find(L'\\', pos);
    size_t segLen = (next == std::wstring::npos) ? (rel.size() - pos) : (next - pos);
    if (segLen == 0) return false;
    if (segLen == 1 && rel[pos] == L'.') return false;
    if (segLen == 2 && rel[pos] == L'.' && rel[pos + 1] == L'.') return false;
    if (next == std::wstring::npos) break;
    pos = next + 1;
  }

  outRelPath = std::move(rel);
  return true;
}

bool IsCancelRequested(extra_parameters* extra) {
  if (g_ui.unpack.cancelRequested.load(std::memory_order_relaxed)) return true;
  if (extra && extra->exec_flags && extra->exec_flags->abort != 0) return true;
  return false;
}

bool SeekFile64(HANDLE hFile, uint64_t offset) {
  LARGE_INTEGER li{};
  li.QuadPart = static_cast<LONGLONG>(offset);
  return SetFilePointerEx(hFile, li, nullptr, FILE_BEGIN) != FALSE;
}

bool ReadExactAtCurrentPos(HANDLE hFile, void* dst, DWORD byteCount) {
  auto* out = static_cast<uint8_t*>(dst);
  DWORD total = 0;
  while (total < byteCount) {
    DWORD got = 0;
    if (!ReadFile(hFile, out + total, byteCount - total, &got, nullptr) || got == 0) {
      return false;
    }
    total += got;
  }
  return true;
}

bool TryReadRkpkFooterAt(HANDLE hFile, uint64_t logicalEof,
                         RkpkFooter& outFooter, uint64_t& outPayloadOffset) {
  if (logicalEof <= sizeof(RkpkFooter)) return false;
  if (!SeekFile64(hFile, logicalEof - sizeof(RkpkFooter))) return false;

  RkpkFooter candidate{};
  if (!ReadExactAtCurrentPos(hFile, &candidate, sizeof(candidate))) return false;
  if (std::memcmp(candidate.magic, kRkpkMagic, kRkpkMagicBytes) != 0) return false;
  if (candidate.formatVersion != kRkpkFormatVersion) return false;
  if (candidate.fileCount == 0 || candidate.fileCount > 500000u) return false;
  if (candidate.compressedSize == 0 || candidate.uncompressedSize == 0) return false;
  if (candidate.compressedSize >= logicalEof - sizeof(RkpkFooter)) return false;

  outFooter = candidate;
  outPayloadOffset = logicalEof - sizeof(RkpkFooter) - candidate.compressedSize;
  return true;
}

bool LocateRkpkFooter(HANDLE hFile, uint64_t physicalSize,
                      RkpkFooter& outFooter, uint64_t& outPayloadOffset) {
  if (physicalSize <= sizeof(RkpkFooter)) return false;

  // 1. Check PE IMAGE_DIRECTORY_ENTRY_SECURITY in case Authenticode signature was appended after !finalize.
  uint8_t peHdr[4096] = {};
  if (SeekFile64(hFile, 0)) {
    DWORD hdrRead = 0;
    const DWORD toRead = static_cast<DWORD>((std::min)(physicalSize, static_cast<uint64_t>(sizeof(peHdr))));
    if (ReadFile(hFile, peHdr, toRead, &hdrRead, nullptr) && hdrRead >= sizeof(IMAGE_DOS_HEADER)) {
      const auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(peHdr);
      if (dos->e_magic == IMAGE_DOS_SIGNATURE && dos->e_lfanew > 0) {
        const size_t ntOff = static_cast<size_t>(dos->e_lfanew);
        if (ntOff + sizeof(DWORD) + sizeof(IMAGE_FILE_HEADER) + sizeof(WORD) <= hdrRead) {
          const WORD optMagic = *reinterpret_cast<const WORD*>(
              peHdr + ntOff + sizeof(DWORD) + sizeof(IMAGE_FILE_HEADER));
          DWORD secFileOffset = 0;
          DWORD secSize = 0;
          if (optMagic == IMAGE_NT_OPTIONAL_HDR32_MAGIC &&
              ntOff + sizeof(IMAGE_NT_HEADERS32) <= hdrRead) {
            const auto* nt32 = reinterpret_cast<const IMAGE_NT_HEADERS32*>(peHdr + ntOff);
            if (nt32->OptionalHeader.NumberOfRvaAndSizes > IMAGE_DIRECTORY_ENTRY_SECURITY) {
              secFileOffset = nt32->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_SECURITY].VirtualAddress;
              secSize = nt32->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_SECURITY].Size;
            }
          } else if (optMagic == IMAGE_NT_OPTIONAL_HDR64_MAGIC &&
                     ntOff + sizeof(IMAGE_NT_HEADERS64) <= hdrRead) {
            const auto* nt64 = reinterpret_cast<const IMAGE_NT_HEADERS64*>(peHdr + ntOff);
            if (nt64->OptionalHeader.NumberOfRvaAndSizes > IMAGE_DIRECTORY_ENTRY_SECURITY) {
              secFileOffset = nt64->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_SECURITY].VirtualAddress;
              secSize = nt64->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_SECURITY].Size;
            }
          }
          if (secFileOffset > sizeof(RkpkFooter) && secSize > 0 &&
              static_cast<uint64_t>(secFileOffset) + static_cast<uint64_t>(secSize) <= physicalSize) {
            // Authenticode signtool pads 0..7 zero bytes before WIN_CERTIFICATE for 8-byte alignment.
            for (uint64_t pad = 0; pad < 8; ++pad) {
              if (static_cast<uint64_t>(secFileOffset) > sizeof(RkpkFooter) + pad &&
                  TryReadRkpkFooterAt(hFile, static_cast<uint64_t>(secFileOffset) - pad,
                                      outFooter, outPayloadOffset)) {
                return true;
              }
            }
          }
        }
      }
    }
  }

  // 2. Standard unsigned PE overlay at physical EOF.
  return TryReadRkpkFooterAt(hFile, physicalSize, outFooter, outPayloadOffset);
}

bool VerifyPayloadSha256Preflight(HANDLE hFile, uint64_t payloadOffset, const RkpkFooter& footer,
                                  bool zh, extra_parameters* extra, std::wstring& outErr) {
  g_ui.unpack.phase.store(static_cast<int>(UnpackPhase::VerifyingSha256), std::memory_order_relaxed);
  g_ui.unpack.doneBytes.store(0, std::memory_order_relaxed);
  g_ui.unpack.totalBytes.store((std::max)(footer.compressedSize, static_cast<uint64_t>(1)),
                               std::memory_order_relaxed);

  ScopedBcryptSha256 sha;
  if (!sha.Init()) {
    outErr = PickMsg(zh, L"无法初始化系统 SHA-256 校验组件 (CNG)。",
                     L"Failed to initialize Windows CNG SHA-256 provider.");
    return false;
  }

  if (!SeekFile64(hFile, payloadOffset)) {
    outErr = PickMsg(zh, L"无法定位安装包数据偏移。",
                     L"Failed to seek to installer payload offset.");
    return false;
  }

  std::vector<uint8_t> chunk(kSha256ChunkBytes);
  uint64_t remaining = footer.compressedSize;
  while (remaining > 0) {
    if (IsCancelRequested(extra)) {
      outErr = L"ABORTED";
      return false;
    }
    const DWORD toRead = static_cast<DWORD>(
        (std::min)(remaining, static_cast<uint64_t>(chunk.size())));
    if (!ReadExactAtCurrentPos(hFile, chunk.data(), toRead)) {
      outErr = PickMsg(zh, L"读取安装包载荷失败（文件可能被截断），现有安装未受影响。",
                       L"Failed to read installer payload (file may be truncated). Existing installation was not modified.");
      return false;
    }
    if (!NT_SUCCESS(BCryptHashData(sha.hHash, chunk.data(), toRead, 0))) {
      outErr = PickMsg(zh, L"计算安装包 SHA-256 校验值失败。",
                       L"Failed to compute installer SHA-256 digest.");
      return false;
    }
    remaining -= toRead;
    g_ui.unpack.doneBytes.fetch_add(toRead, std::memory_order_relaxed);
  }

  uint8_t digest[32] = {};
  if (!NT_SUCCESS(BCryptFinishHash(sha.hHash, digest, sizeof(digest), 0)) ||
      std::memcmp(digest, footer.sha256, sizeof(digest)) != 0) {
    outErr = PickMsg(zh, L"安装包数据校验失败（文件可能下载不完整），现有安装未受影响。",
                     L"Package integrity check failed (download may be incomplete). Existing installation was not modified.");
    return false;
  }
  return true;
}

void DeleteDirectoryTreeContents(const std::wstring& dirAbsPath) {
  std::wstring pattern = ToWin32LongPath(dirAbsPath + L"\\*");
  WIN32_FIND_DATAW ffd{};
  HANDLE hFind = FindFirstFileW(pattern.c_str(), &ffd);
  if (hFind == INVALID_HANDLE_VALUE) return;

  do {
    if (lstrcmpW(ffd.cFileName, L".") == 0 || lstrcmpW(ffd.cFileName, L"..") == 0) {
      continue;
    }
    std::wstring child = dirAbsPath + L"\\" + ffd.cFileName;
    std::wstring childLong = ToWin32LongPath(child);

    if ((ffd.dwFileAttributes & FILE_ATTRIBUTE_READONLY) != 0) {
      SetFileAttributesW(childLong.c_str(), ffd.dwFileAttributes & ~FILE_ATTRIBUTE_READONLY);
    }

    if ((ffd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
      // Never follow symlinks / NTFS junctions out of web-ui\build\client.
      if ((ffd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0) {
        DeleteDirectoryTreeContents(child);
      }
      RemoveDirectoryW(childLong.c_str());
    } else {
      DeleteFileW(childLong.c_str());
    }
  } while (FindNextFileW(hFind, &ffd));

  FindClose(hFind);
}

void CleanStaleWebUiClientDir(const std::wstring& instDirClean) {
  g_ui.unpack.phase.store(static_cast<int>(UnpackPhase::CleaningStaleWebUi),
                          std::memory_order_relaxed);

  // Strict path boundary invariant: ONLY clean <instDir>\web-ui\build\client (pure Vite static output).
  // Never touch <instDir>\pc-data or any other user/root folder.
  const std::wstring targetDir = instDirClean + L"\\web-ui\\build\\client";
  if (targetDir.size() <= instDirClean.size() + 18 ||
      !EndsWithCaseInsensitive(targetDir, L"\\web-ui\\build\\client")) {
    return;
  }
  const std::wstring relSuffix = targetDir.substr(instDirClean.size() + 1);
  if (ContainsSegmentCaseInsensitive(relSuffix, L"pc-data")) {
    return;
  }

  const std::wstring targetLong = ToWin32LongPath(targetDir);
  DWORD attrs = GetFileAttributesW(targetLong.c_str());
  if (attrs != INVALID_FILE_ATTRIBUTES &&
      (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
      (attrs & FILE_ATTRIBUTE_REPARSE_POINT) == 0) {
    DeleteDirectoryTreeContents(targetDir);
  }

  // Also purge legacy pre-2.0 root-level frontend remnants (<instDir>\app-icon.png, favicon.ico,
  // index.html, assets\) left behind by older installers before static assets moved under
  // web-ui\build\client — preventing third-party Docks / launchers from picking up stale icons.
  static const WCHAR* const kLegacyRootFiles[] = {
      L"app-icon.png",
      L"favicon.ico",
      L"index.html",
  };
  for (const WCHAR* name : kLegacyRootFiles) {
    const std::wstring fPath = ToWin32LongPath(instDirClean + L"\\" + name);
    DWORD fAttrs = GetFileAttributesW(fPath.c_str());
    if (fAttrs != INVALID_FILE_ATTRIBUTES && (fAttrs & FILE_ATTRIBUTE_DIRECTORY) == 0) {
      if ((fAttrs & FILE_ATTRIBUTE_READONLY) != 0) {
        SetFileAttributesW(fPath.c_str(), fAttrs & ~FILE_ATTRIBUTE_READONLY);
      }
      DeleteFileW(fPath.c_str());
    }
  }
  const std::wstring legacyAssetsDir = instDirClean + L"\\assets";
  const std::wstring legacyAssetsLong = ToWin32LongPath(legacyAssetsDir);
  DWORD aAttrs = GetFileAttributesW(legacyAssetsLong.c_str());
  if (aAttrs != INVALID_FILE_ATTRIBUTES &&
      (aAttrs & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
      (aAttrs & FILE_ATTRIBUTE_REPARSE_POINT) == 0) {
    DeleteDirectoryTreeContents(legacyAssetsDir);
    RemoveDirectoryW(legacyAssetsLong.c_str());
  }
}

bool EnsureDirectoryChain(const std::wstring& dirAbsPath,
                          std::unordered_set<std::wstring>& cache) {
  if (dirAbsPath.empty()) return false;
  if (cache.find(dirAbsPath) != cache.end()) return true;

  // Find root prefix length (e.g. "D:\" or "\\server\share\")
  size_t rootEnd = 0;
  if (dirAbsPath.size() >= 3 && dirAbsPath[1] == L':' && dirAbsPath[2] == L'\\') {
    rootEnd = 3;
  } else if (dirAbsPath.rfind(L"\\\\", 0) == 0) {
    size_t s1 = dirAbsPath.find(L'\\', 2);
    if (s1 != std::wstring::npos) {
      size_t s2 = dirAbsPath.find(L'\\', s1 + 1);
      rootEnd = (s2 == std::wstring::npos) ? dirAbsPath.size() : (s2 + 1);
    }
  }

  size_t pos = rootEnd;
  while (pos <= dirAbsPath.size()) {
    size_t next = dirAbsPath.find(L'\\', pos);
    std::wstring prefix = (next == std::wstring::npos) ? dirAbsPath : dirAbsPath.substr(0, next);
    if (!prefix.empty() && cache.find(prefix) == cache.end()) {
      std::wstring winPrefix = ToWin32LongPath(prefix);
      if (!CreateDirectoryW(winPrefix.c_str(), nullptr)) {
        DWORD err = GetLastError();
        if (err != ERROR_ALREADY_EXISTS) {
          DWORD attr = GetFileAttributesW(winPrefix.c_str());
          if (attr == INVALID_FILE_ATTRIBUTES || (attr & FILE_ATTRIBUTE_DIRECTORY) == 0) {
            return false;
          }
        }
      }
      cache.insert(prefix);
    }
    if (next == std::wstring::npos) break;
    pos = next + 1;
  }
  return true;
}

HANDLE OpenDestFileWithRetry(const std::wstring& winDestPath, extra_parameters* extra,
                             DWORD& outLastErr) {
  outLastErr = ERROR_SUCCESS;
  for (int attempt = 0; attempt <= kFileOpenMaxRetries; ++attempt) {
    HANDLE h = CreateFileW(winDestPath.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
                           CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN,
                           nullptr);
    if (h != INVALID_HANDLE_VALUE) {
      return h;
    }

    outLastErr = GetLastError();
    DWORD attrs = GetFileAttributesW(winDestPath.c_str());
    if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_READONLY) != 0) {
      SetFileAttributesW(winDestPath.c_str(), attrs & ~FILE_ATTRIBUTE_READONLY);
      h = CreateFileW(winDestPath.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
                      CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN,
                      nullptr);
      if (h != INVALID_HANDLE_VALUE) {
        return h;
      }
      outLastErr = GetLastError();
    }

    const bool transientLock = (outLastErr == ERROR_SHARING_VIOLATION ||
                                outLastErr == ERROR_ACCESS_DENIED ||
                                outLastErr == ERROR_LOCK_VIOLATION ||
                                outLastErr == ERROR_USER_MAPPED_FILE);
    if (!transientLock || attempt == kFileOpenMaxRetries) {
      break;
    }

    for (int s = 0; s < kFileOpenRetrySlices; ++s) {
      if (IsCancelRequested(extra)) return INVALID_HANDLE_VALUE;
      Sleep(kFileOpenRetrySliceMs);
    }
  }
  return INVALID_HANDLE_VALUE;
}

class ZstdPayloadReader {
 public:
  ZstdPayloadReader(HANDLE hExe, uint64_t compBytes, ZSTD_DStream* dstream,
                    bool zh, extra_parameters* extra)
      : hExe_(hExe),
        compRemaining_(compBytes),
        dstream_(dstream),
        zh_(zh),
        extra_(extra),
        inStorage_(kZstdInChunkBytes),
        outStorage_(kZstdOutChunkBytes) {
    zin_.src = inStorage_.data();
    zin_.size = 0;
    zin_.pos = 0;
  }

  bool ReadExact(void* dst, size_t len, std::wstring& outErr) {
    auto* ptr = static_cast<uint8_t*>(dst);
    size_t copied = 0;
    while (copied < len) {
      if (outCursor_ == outAvail_) {
        if (!PumpNextChunk(outErr)) return false;
        if (outAvail_ == 0) {
          outErr = PickMsg(zh_, L"安装包解压流意外提前结束。",
                           L"Unexpected end of compressed installer stream.");
          return false;
        }
      }
      const size_t take = (std::min)(len - copied, outAvail_ - outCursor_);
      std::memcpy(ptr + copied, outStorage_.data() + outCursor_, take);
      outCursor_ += take;
      copied += take;
    }
    return true;
  }

  bool PipeToFile(HANDLE hOut, uint64_t fileSize, const std::wstring& displayRelPath,
                  std::atomic<uint64_t>& progressBytes, std::wstring& outErr) {
    uint64_t remaining = fileSize;
    while (remaining > 0) {
      if (IsCancelRequested(extra_)) {
        outErr = L"ABORTED";
        return false;
      }
      if (outCursor_ == outAvail_) {
        if (!PumpNextChunk(outErr)) return false;
        if (outAvail_ == 0) {
          outErr = PickMsg(zh_, L"安装包解压文件数据被截断：",
                           L"Truncated compressed file data for: ") +
                   displayRelPath;
          return false;
        }
      }

      const size_t avail = outAvail_ - outCursor_;
      const DWORD toWrite = static_cast<DWORD>(
          (std::min)(remaining, static_cast<uint64_t>(avail)));
      const uint8_t* writePtr = outStorage_.data() + outCursor_;
      DWORD writtenTotal = 0;
      while (writtenTotal < toWrite) {
        DWORD written = 0;
        if (!WriteFile(hOut, writePtr + writtenTotal, toWrite - writtenTotal, &written, nullptr) ||
            written == 0) {
          DWORD gle = GetLastError();
          outErr = FormatWin32ErrMsg(zh_, L"写入文件失败（请检查磁盘剩余空间）：",
                                     L"Failed to write file (check free disk space): ",
                                     displayRelPath, gle);
          return false;
        }
        writtenTotal += written;
      }

      outCursor_ += toWrite;
      remaining -= toWrite;
      progressBytes.fetch_add(toWrite, std::memory_order_relaxed);
    }
    return true;
  }

  bool EnsureStreamDrained(std::wstring& outErr) {
    if (outCursor_ < outAvail_) {
      outErr = PickMsg(zh_, L"安装包流尾部存在多余未解析数据。",
                       L"Unexpected trailing data at end of RKPK stream.");
      return false;
    }
    if (frameComplete_ && compRemaining_ == 0 && zin_.pos == zin_.size) {
      return true;
    }
    if (!PumpNextChunk(outErr)) return false;
    if (outAvail_ != 0 || compRemaining_ != 0 || zin_.pos != zin_.size) {
      outErr = PickMsg(zh_, L"安装包压缩帧边界不一致。",
                       L"RKPK Zstandard frame boundary mismatch.");
      return false;
    }
    return true;
  }

 private:
  bool PumpNextChunk(std::wstring& outErr) {
    outCursor_ = 0;
    outAvail_ = 0;

    while (outAvail_ == 0) {
      if (IsCancelRequested(extra_)) {
        outErr = L"ABORTED";
        return false;
      }

      if (zin_.pos == zin_.size && compRemaining_ > 0) {
        const DWORD toRead = static_cast<DWORD>(
            (std::min)(compRemaining_, static_cast<uint64_t>(inStorage_.size())));
        if (!ReadExactAtCurrentPos(hExe_, inStorage_.data(), toRead)) {
          outErr = PickMsg(zh_, L"读取安装包压缩块失败。",
                           L"Failed to read compressed chunk from installer.");
          return false;
        }
        compRemaining_ -= toRead;
        zin_.src = inStorage_.data();
        zin_.size = toRead;
        zin_.pos = 0;
      }

      if (zin_.pos == zin_.size && compRemaining_ == 0 && frameComplete_) {
        return true;
      }

      ZSTD_outBuffer zout{outStorage_.data(), outStorage_.size(), 0};
      const size_t prevInPos = zin_.pos;
      const size_t ret = ZSTD_decompressStream(dstream_, &zout, &zin_);
      if (ZSTD_isError(ret)) {
        outErr = PickMsg(zh_, L"Zstandard 解压数据损坏。",
                         L"Corrupted Zstandard compressed stream.");
        return false;
      }

      frameComplete_ = (ret == 0);
      outAvail_ = zout.pos;

      if (outAvail_ == 0 && zin_.pos == prevInPos && compRemaining_ == 0) {
        if (!frameComplete_) {
          outErr = PickMsg(zh_, L"Zstandard 压缩帧未完整结束。",
                           L"Incomplete Zstandard compressed frame.");
          return false;
        }
        return true;
      }
    }
    return true;
  }

  HANDLE hExe_;
  uint64_t compRemaining_;
  ZSTD_DStream* dstream_;
  bool zh_;
  extra_parameters* extra_;
  std::vector<uint8_t> inStorage_;
  std::vector<uint8_t> outStorage_;
  ZSTD_inBuffer zin_{};
  size_t outCursor_ = 0;
  size_t outAvail_ = 0;
  bool frameComplete_ = false;
};

void ApplyMtimeUnixMs(HANDLE hFile, int64_t mtimeUnixMs) {
  if (mtimeUnixMs <= 0) return;
  constexpr uint64_t kEpochDiff100Ns = 116444736000000000ULL;
  const uint64_t ticks = kEpochDiff100Ns + static_cast<uint64_t>(mtimeUnixMs) * 10000ULL;
  FILETIME ft{};
  ft.dwLowDateTime = static_cast<DWORD>(ticks & 0xFFFFFFFFULL);
  ft.dwHighDateTime = static_cast<DWORD>(ticks >> 32);
  // Advance BOTH CreationTime and LastWriteTime so NTFS CREATE_ALWAYS / tunneling never
  // keeps an old CreationTime on overwritten PE binaries (third-party Docks such as
  // MyDockFinder fingerprint cached icons using CreationTime).
  SetFileTime(hFile, &ft, nullptr, &ft);
}

std::wstring RunUnpackPipeline(const std::wstring& exePathRaw,
                               const std::wstring& instDirRaw,
                               bool zh,
                               extra_parameters* extra) {
  const std::wstring exePath = CanonicalizeWin32Path(exePathRaw);
  const std::wstring instDirClean = TrimTrailingSlashes(CanonicalizeWin32Path(instDirRaw));
  if (exePath.empty() || instDirClean.size() < 3) {
    return PickMsg(zh, L"安装路径无效。", L"Invalid installation directory path.");
  }

  ScopedHandle hExe(CreateFileW(
      ToWin32LongPath(exePath).c_str(), GENERIC_READ,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
  if (!hExe.Valid()) {
    return FormatWin32ErrMsg(zh, L"无法打开安装包文件：", L"Failed to open installer executable: ",
                             exePath, GetLastError());
  }

  LARGE_INTEGER physLi{};
  if (!GetFileSizeEx(hExe.h, &physLi) || physLi.QuadPart <= static_cast<LONGLONG>(sizeof(RkpkFooter))) {
    return PickMsg(zh, L"安装包文件大小异常。", L"Invalid installer file size.");
  }
  const uint64_t physicalSize = static_cast<uint64_t>(physLi.QuadPart);

  RkpkFooter footer{};
  uint64_t payloadOffset = 0;
  if (!LocateRkpkFooter(hExe.h, physicalSize, footer, payloadOffset)) {
    return PickMsg(zh, L"未找到有效的安装包数据载荷 (RKPK v1)，现有安装未受影响。",
                   L"Missing or invalid installer payload (RKPK v1). Existing installation was not modified.");
  }

  // Step 0: Full streaming SHA-256 preflight BEFORE modifying $INSTDIR (zero-destruction upgrade guarantee).
  std::wstring err;
  if (!VerifyPayloadSha256Preflight(hExe.h, payloadOffset, footer, zh, extra, err)) {
    return err;
  }

  // Step 1: Targeted cleanup of stale cross-version hashed Vite assets under $INSTDIR\web-ui\build\client ONLY.
  std::unordered_set<std::wstring> createdDirs;
  if (!EnsureDirectoryChain(instDirClean, createdDirs)) {
    return FormatWin32ErrMsg(zh, L"无法创建安装目录：", L"Failed to create installation directory: ",
                             instDirClean, GetLastError());
  }
  CleanStaleWebUiClientDir(instDirClean);

  // Step 2: Streaming in-process Zstandard decompression directly to destination files.
  g_ui.unpack.phase.store(static_cast<int>(UnpackPhase::ExtractingFiles), std::memory_order_relaxed);
  g_ui.unpack.doneBytes.store(0, std::memory_order_relaxed);
  g_ui.unpack.totalBytes.store((std::max)(footer.uncompressedSize, static_cast<uint64_t>(1)),
                               std::memory_order_relaxed);

  if (!SeekFile64(hExe.h, payloadOffset)) {
    return PickMsg(zh, L"无法重新定位安装包压缩流。", L"Failed to seek to compressed payload stream.");
  }

  ScopedZstdDStream zds;
  if (!zds.s || ZSTD_isError(ZSTD_initDStream(zds.s))) {
    return PickMsg(zh, L"初始化 Zstandard 解码器失败。", L"Failed to initialize Zstandard decoder.");
  }

  ZstdPayloadReader reader(hExe.h, footer.compressedSize, zds.s, zh, extra);
  std::vector<char> pathBuf(kRkpkMaxPathBytes);

  for (uint32_t i = 0; i < footer.fileCount; ++i) {
    if (IsCancelRequested(extra)) {
      return L"ABORTED";
    }

    uint8_t rawHdr[kRkpkEntryFixedHeaderSize] = {};
    if (!reader.ReadExact(rawHdr, sizeof(rawHdr), err)) {
      return err;
    }

    uint16_t pathLen = 0;
    uint64_t fileSize = 0;
    int64_t mtimeUnixMs = 0;
    std::memcpy(&pathLen, rawHdr + 0, sizeof(pathLen));
    std::memcpy(&fileSize, rawHdr + 2, sizeof(fileSize));
    std::memcpy(&mtimeUnixMs, rawHdr + 10, sizeof(mtimeUnixMs));

    if (pathLen == 0 || pathLen > kRkpkMaxPathBytes) {
      return PickMsg(zh, L"安装包内文件路径长度非法。", L"Invalid file path length inside RKPK stream.");
    }
    if (!reader.ReadExact(pathBuf.data(), pathLen, err)) {
      return err;
    }

    std::wstring relPath;
    if (!ValidateAndNormalizeRelPath(pathBuf.data(), pathLen, relPath)) {
      return PickMsg(zh, L"安装包内检测到非法相对路径，已安全中止。",
                     L"Unsafe relative file path detected inside package; aborted.");
    }

    g_ui.unpack.doneBytes.fetch_add(kRkpkEntryFixedHeaderSize + pathLen, std::memory_order_relaxed);
    {
      std::lock_guard<std::mutex> lock(g_ui.unpack.mtx);
      g_ui.unpack.currentRelPath = relPath;
      g_ui.unpack.pendingLogPaths.push_back(relPath);
    }

    const std::wstring fullDest = instDirClean + L"\\" + relPath;
    const size_t lastSlash = fullDest.rfind(L'\\');
    if (lastSlash != std::wstring::npos && lastSlash > 2) {
      const std::wstring parentDir = fullDest.substr(0, lastSlash);
      if (!EnsureDirectoryChain(parentDir, createdDirs)) {
        return FormatWin32ErrMsg(zh, L"无法创建目标子目录：", L"Failed to create directory: ",
                                 parentDir, GetLastError());
      }
    }

    const std::wstring winDest = ToWin32LongPath(fullDest);
    DWORD openErr = ERROR_SUCCESS;
    ScopedHandle hOut(OpenDestFileWithRetry(winDest, extra, openErr));
    if (!hOut.Valid()) {
      if (IsCancelRequested(extra)) return L"ABORTED";
      return FormatWin32ErrMsg(zh, L"无法写入文件（可能仍被后台进程占用）：",
                               L"Cannot overwrite file (may still be in use): ",
                               relPath, openErr);
    }

    if (!reader.PipeToFile(hOut.h, fileSize, relPath, g_ui.unpack.doneBytes, err)) {
      hOut.Close();
      DeleteFileW(winDest.c_str());
      return err;
    }

    ApplyMtimeUnixMs(hOut.h, mtimeUnixMs);
    hOut.Close();
  }

  if (!reader.EnsureStreamDrained(err)) {
    return err;
  }

  if (g_ui.unpack.doneBytes.load(std::memory_order_relaxed) != footer.uncompressedSize) {
    return PickMsg(zh, L"解压总字节数与校验清单不一致。",
                   L"Extracted total byte count does not match package footer.");
  }

  return L"0";
}

struct WorkerCallCtx {
  std::wstring exePath;
  std::wstring instDir;
  bool zh = true;
  extra_parameters* extra = nullptr;
  std::wstring result;
};

DWORD WINAPI UnpackWorkerThreadProc(LPVOID param) {
  auto* ctx = static_cast<WorkerCallCtx*>(param);
  ctx->result = RunUnpackPipeline(ctx->exePath, ctx->instDir, ctx->zh, ctx->extra);
  return 0;
}

}  // namespace

void SyncUnpackProgressToUi(bool finalFlush, bool succeeded) {
  if (!g_ui.initialized) return;

  const bool zh = (g_ui.langId == 2052);
  const auto phase = static_cast<UnpackPhase>(
      g_ui.unpack.phase.load(std::memory_order_relaxed));
  const uint64_t done = g_ui.unpack.doneBytes.load(std::memory_order_relaxed);
  const uint64_t total = (std::max)(g_ui.unpack.totalBytes.load(std::memory_order_relaxed),
                                    static_cast<uint64_t>(1));
  double ratio = static_cast<double>(done) / static_cast<double>(total);
  if (ratio < 0.0) ratio = 0.0;
  if (ratio > 1.0) ratio = 1.0;

  std::wstring curRel;
  std::vector<std::wstring> batchLogs;
  const bool logVisible = (g_ui.hwndLog && IsWindow(g_ui.hwndLog) && IsWindowVisible(g_ui.hwndLog));
  {
    std::lock_guard<std::mutex> lock(g_ui.unpack.mtx);
    curRel = g_ui.unpack.currentRelPath;
    if ((logVisible || finalFlush) && !g_ui.unpack.pendingLogPaths.empty()) {
      batchLogs.swap(g_ui.unpack.pendingLogPaths);
    }
  }

  if (!batchLogs.empty() && g_ui.hwndLog && IsWindow(g_ui.hwndLog)) {
    const WCHAR* prefix = zh ? L"解压缩: " : L"Extract: ";
    SendMessageW(g_ui.hwndLog, WM_SETREDRAW, FALSE, 0);
    int itemIdx = static_cast<int>(SendMessageW(g_ui.hwndLog, LVM_GETITEMCOUNT, 0, 0));
    SendMessageW(g_ui.hwndLog, LVM_SETITEMCOUNT,
                 static_cast<WPARAM>(itemIdx + static_cast<int>(batchLogs.size())),
                 LVSICF_NOINVALIDATEALL | LVSICF_NOSCROLL);

    std::wstring lineBuf;
    lineBuf.reserve(128);
    for (const auto& rel : batchLogs) {
      lineBuf.assign(prefix);
      lineBuf.append(rel);
      LVITEMW lvi{};
      lvi.mask = LVIF_TEXT;
      lvi.iItem = itemIdx++;
      lvi.iSubItem = 0;
      lvi.pszText = lineBuf.data();
      SendMessageW(g_ui.hwndLog, LVM_INSERTITEMW, 0, reinterpret_cast<LPARAM>(&lvi));
    }
    if (itemIdx > 0 && logVisible) {
      SendMessageW(g_ui.hwndLog, LVM_ENSUREVISIBLE, static_cast<WPARAM>(itemIdx - 1), FALSE);
    }
    SendMessageW(g_ui.hwndLog, WM_SETREDRAW, TRUE, 0);
    if (logVisible) {
      InvalidateRect(g_ui.hwndLog, nullptr, FALSE);
    }
  }

  if (finalFlush) {
    if (succeeded) {
      if (g_ui.progTarget < 0.98f) g_ui.progTarget = 0.98f;
      if (g_ui.hwndProgress && IsWindow(g_ui.hwndProgress)) {
        SendMessageW(g_ui.hwndProgress, PBM_SETRANGE32, 0, 1000);
        SendMessageW(g_ui.hwndProgress, PBM_SETPOS, 980, 0);
      }
    }
    if (g_ui.hwndInner && IsWindow(g_ui.hwndInner)) {
      InvalidateRect(g_ui.hwndInner, nullptr, FALSE);
    }
    return;
  }

  float nextTarget = g_ui.progTarget;
  if (phase == UnpackPhase::VerifyingSha256) {
    nextTarget = (std::max)(nextTarget, static_cast<float>(0.02 + 0.03 * ratio));
    g_ui.statusText = zh ? L"正在校验安装包完整性…" : L"Verifying package integrity…";
    g_ui.lastRawStatusInput.clear();
  } else if (phase == UnpackPhase::CleaningStaleWebUi) {
    nextTarget = (std::max)(nextTarget, 0.05f);
    g_ui.statusText = zh ? L"正在清理旧版缓存资源…" : L"Cleaning previous build assets…";
    g_ui.lastRawStatusInput.clear();
  } else if (phase == UnpackPhase::ExtractingFiles) {
    nextTarget = (std::max)(nextTarget, static_cast<float>(0.05 + 0.93 * ratio));
    if (!curRel.empty()) {
      g_ui.statusText = (zh ? L"解压缩: " : L"Extract: ") + curRel;
      g_ui.lastRawStatusInput.clear();
    }
  }
  g_ui.progTarget = nextTarget;
}

std::wstring ExecuteExtractPayload(const std::wstring& exePath,
                                   const std::wstring& instDir,
                                   bool preferChinese,
                                   extra_parameters* extra) {
  const bool silent = !g_ui.initialized ||
                      !g_ui.hwndParent ||
                      !IsWindow(g_ui.hwndParent) ||
                      (extra && extra->exec_flags && extra->exec_flags->silent != 0);

  g_ui.unpack.Reset();

  // Case 1: Headless /S silent mode (zero HWND interaction).
  if (silent) {
    std::wstring res = RunUnpackPipeline(exePath, instDir, preferChinese, extra);
    g_ui.unpack.Reset();
    return res;
  }

  const DWORD uiTid = GetWindowThreadProcessId(g_ui.hwndParent, nullptr);
  const DWORD curTid = GetCurrentThreadId();
  g_ui.unpack.active.store(true, std::memory_order_release);

  // Case 2: Standard NSIS Section Install (already running on NSIS's background install_thread
  // while the UI main thread runs its own message loop and 60Hz TickMasterFrame).
  if (uiTid != 0 && curTid != uiTid) {
    PostMessageW(g_ui.hwndParent, kMsgUnpackWake, 0, 0);
    std::wstring res = RunUnpackPipeline(exePath, instDir, preferChinese, extra);
    g_ui.unpack.active.store(false, std::memory_order_release);
    if (IsWindow(g_ui.hwndParent)) {
      SendMessageW(g_ui.hwndParent, kMsgUnpackFlush, (res == L"0") ? 1 : 0, 0);
    }
    return res;
  }

  // Case 3: Called directly on the UI main thread — spawn worker thread and pump messages at 60Hz.
  WorkerCallCtx ctx{exePath, instDir, preferChinese, extra, L""};
  ScopedHandle hThread(CreateThread(nullptr, 0, UnpackWorkerThreadProc, &ctx, 0, nullptr));
  if (!hThread.Valid()) {
    std::wstring res = RunUnpackPipeline(exePath, instDir, preferChinese, extra);
    g_ui.unpack.active.store(false, std::memory_order_release);
    SyncUnpackProgressToUi(true, res == L"0");
    return res;
  }

  g_ui.progAnimActive = true;
  EnsureMasterTimer();
  bool sawQuit = false;
  int quitCode = 0;
  for (;;) {
    DWORD wait = MsgWaitForMultipleObjects(1, &hThread.h, FALSE, 16, QS_ALLINPUT);
    if (wait == WAIT_OBJECT_0) break;
    if (wait == WAIT_OBJECT_0 + 1) {
      MSG msg{};
      while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
        if (msg.message == WM_QUIT) {
          g_ui.unpack.cancelRequested.store(true, std::memory_order_relaxed);
          sawQuit = true;
          quitCode = static_cast<int>(msg.wParam);
          break;
        }
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
      }
      if (sawQuit) break;
    }
    SyncUnpackProgressToUi(false, false);
  }

  WaitForSingleObject(hThread.h, INFINITE);
  if (sawQuit) {
    PostQuitMessage(quitCode);
  }
  g_ui.unpack.active.store(false, std::memory_order_release);
  if (ctx.result == L"0") {
    g_ui.unpackCompleted = true;
  } else {
    g_ui.unpackHalted = true;
  }
  SyncUnpackProgressToUi(true, ctx.result == L"0");
  return ctx.result;
}

}  // namespace rk
