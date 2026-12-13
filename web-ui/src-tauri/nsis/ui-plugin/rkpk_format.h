#pragma once

#include <cstddef>
#include <cstdint>

namespace rk {

// RKPK v1 PE overlay container format appended at makensis !finalize time.
// All multi-byte integer fields are stored in Little-Endian byte order.
//
// Stream entry wire layout (inside the Zstandard-compressed stream, repeated fileCount times):
//   uint16_t pathLen;            // UTF-8 relative path length in bytes (1..4096, '\' separator)
//   uint64_t fileSize;           // Uncompressed file payload byte length
//   int64_t  mtimeUnixMs;        // Source file modification timestamp (UTC Unix epoch milliseconds)
//   uint8_t  pathUtf8[pathLen];  // Relative destination path under $INSTDIR (no NUL terminator)
//   uint8_t  fileData[fileSize]; // Raw file bytes
constexpr uint32_t kRkpkFormatVersion = 1u;
constexpr size_t kRkpkMagicBytes = 16u;
constexpr char kRkpkMagic[kRkpkMagicBytes] = {
    'R', 'I', 'K', 'K', 'A', 'H', 'U', 'B', '_', 'R', 'K', 'P', 'K', '_', 'V', '1'};
constexpr size_t kRkpkEntryFixedHeaderSize =
    sizeof(uint16_t) + sizeof(uint64_t) + sizeof(int64_t);  // 18 bytes
constexpr uint16_t kRkpkMaxPathBytes = 4096u;

#pragma pack(push, 1)
struct RkpkFooter {
  uint64_t compressedSize;    // Offset 0  (8B) : Zstd compressed stream byte length
  uint64_t uncompressedSize;  // Offset 8  (8B) : Total uncompressed stream byte length
  uint32_t fileCount;         // Offset 16 (4B) : Number of file records in the stream
  uint32_t formatVersion;     // Offset 20 (4B) : Must equal kRkpkFormatVersion (1)
  uint8_t sha256[32];         // Offset 24 (32B): SHA-256 digest of the compressed Zstd stream
  char magic[16];             // Offset 56 (16B): Exact 16 bytes "RIKKAHUB_RKPK_V1"
};
#pragma pack(pop)

static_assert(sizeof(RkpkFooter) == 72, "RkpkFooter must be exactly 72 bytes");
static_assert(offsetof(RkpkFooter, compressedSize) == 0, "compressedSize offset mismatch");
static_assert(offsetof(RkpkFooter, uncompressedSize) == 8, "uncompressedSize offset mismatch");
static_assert(offsetof(RkpkFooter, fileCount) == 16, "fileCount offset mismatch");
static_assert(offsetof(RkpkFooter, formatVersion) == 20, "formatVersion offset mismatch");
static_assert(offsetof(RkpkFooter, sha256) == 24, "sha256 offset mismatch");
static_assert(offsetof(RkpkFooter, magic) == 56, "magic offset mismatch");
static_assert(kRkpkEntryFixedHeaderSize == 18, "Entry fixed header must be 18 bytes");

}  // namespace rk
