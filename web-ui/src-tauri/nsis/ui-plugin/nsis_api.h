#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>

// Minimal NSIS 3.x x86-unicode plugin ABI (matches NSIS Examples/Plugin/nsis/api.h).
#define NSISPIAPIVER_1_0 0x00010000

enum NSPIM {
  NSPIM_UNLOAD = 0,
  NSPIM_GUIUNLOAD = 1,
};

typedef UINT_PTR(__cdecl* NSISPLUGINCALLBACK)(enum NSPIM);

struct exec_flags_t {
  int autoclose;
  int all_user_var;
  int exec_error;
  int abort;
  int exec_reboot;
  int reboot_called;
  int cur_insttype;
  int plugin_api_version;
  int silent;
  int instdir_error;
  int rtl;
  int errlvl;
  int alter_reg_view;
  int status_update;
};

struct extra_parameters {
  exec_flags_t* exec_flags;
  int(__stdcall* ExecuteCodeSegment)(int, HWND);
  void(__stdcall* validate_filename)(WCHAR*);
  int(__stdcall* RegisterPluginCallback)(HMODULE, NSISPLUGINCALLBACK);
};

struct stack_t {
  stack_t* next;
  WCHAR text[1];
};

enum NsisVarIndex {
  INST_0 = 0,
  INST_1, INST_2, INST_3, INST_4, INST_5, INST_6, INST_7, INST_8, INST_9,
  INST_R0, INST_R1, INST_R2, INST_R3, INST_R4, INST_R5, INST_R6, INST_R7, INST_R8, INST_R9,
  INST_CMDLINE,
  INST_INSTDIR,
  INST_OUTDIR,
  INST_EXEDIR,
  INST_LANG,
  __INST_LAST
};

#define NSIS_EXPORT extern "C" __declspec(dllexport) void __cdecl

namespace nsis {

inline unsigned int g_stringsize = 1024;
inline stack_t** g_stacktop = nullptr;
inline WCHAR* g_variables = nullptr;
inline extra_parameters* g_extra = nullptr;

inline void InitCall(int string_size, WCHAR* variables, stack_t** stacktop, extra_parameters* extra) {
  g_stringsize = static_cast<unsigned int>(string_size);
  g_variables = variables;
  g_stacktop = stacktop;
  g_extra = extra;
}

inline bool PopString(WCHAR* out, int maxChars) {
  if (!g_stacktop || !*g_stacktop) {
    if (out && maxChars > 0) out[0] = L'\0';
    return false;
  }
  stack_t* th = *g_stacktop;
  if (out && maxChars > 0) {
    lstrcpynW(out, th->text, maxChars);
  }
  *g_stacktop = th->next;
  GlobalFree(static_cast<HGLOBAL>(th));
  return true;
}

inline int PopInt() {
  WCHAR buf[64] = {};
  if (!PopString(buf, 64)) return 0;
  int sign = 1;
  const WCHAR* p = buf;
  if (*p == L'-') { sign = -1; ++p; }
  else if (*p == L'+') { ++p; }
  int val = 0;
  if (p[0] == L'0' && (p[1] == L'x' || p[1] == L'X')) {
    p += 2;
    while (*p) {
      int d = 0;
      if (*p >= L'0' && *p <= L'9') d = *p - L'0';
      else if (*p >= L'a' && *p <= L'f') d = 10 + (*p - L'a');
      else if (*p >= L'A' && *p <= L'F') d = 10 + (*p - L'A');
      else break;
      val = (val << 4) | d;
      ++p;
    }
  } else {
    while (*p >= L'0' && *p <= L'9') {
      val = val * 10 + (*p - L'0');
      ++p;
    }
  }
  return val * sign;
}

inline INT_PTR PopIntPtr() {
  return static_cast<INT_PTR>(PopInt());
}

inline HWND PopHwnd() {
  return reinterpret_cast<HWND>(PopIntPtr());
}

inline void PushString(const WCHAR* str) {
  if (!g_stacktop) return;
  stack_t* th = static_cast<stack_t*>(
      GlobalAlloc(GPTR, sizeof(stack_t) + g_stringsize * sizeof(WCHAR)));
  if (!th) return;
  lstrcpynW(th->text, str ? str : L"", static_cast<int>(g_stringsize));
  th->next = *g_stacktop;
  *g_stacktop = th;
}

inline int GetLangId() {
  if (!g_variables) return 1033;
  const WCHAR* p = g_variables + INST_LANG * g_stringsize;
  int val = 0;
  while (*p >= L'0' && *p <= L'9') {
    val = val * 10 + (*p - L'0');
    ++p;
  }
  return val ? val : 1033;
}

}  // namespace nsis
