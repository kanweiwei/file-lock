#include "file_lock.h"

#include <algorithm>
#include <vector>

namespace
{
#ifdef _WIN32
std::wstring Utf8ToWide(const std::string &s)
{
    if (s.empty())
    {
        return std::wstring();
    }
    int len = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), NULL, 0);
    if (len <= 0)
    {
        return std::wstring();
    }
    std::wstring buf(static_cast<size_t>(len), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), &buf[0], len);
    return buf;
}
#endif

// Maximum transfer size for a single syscall (independent of the JS chunk size,
// this is only a safety net)
const size_t kMaxTransfer = 1u << 24;

std::string ErrorMessage(const char *what, int code)
{
    return std::string(what) + " (code " + std::to_string(code) + ")";
}

} // namespace

Napi::Object FileLock::Init(Napi::Env env, Napi::Object exports)
{
    Napi::Function func = DefineClass(env, "FileLock",
                                      {
                                          InstanceMethod("open", &FileLock::Open),
                                          InstanceMethod("isLocked", &FileLock::IsLocked),
                                          InstanceMethod("size", &FileLock::Size),
                                          InstanceMethod("readAt", &FileLock::ReadAt),
                                          InstanceMethod("writeAt", &FileLock::WriteAt),
                                          InstanceMethod("truncate", &FileLock::Truncate),
                                          InstanceMethod("flush", &FileLock::Flush),
                                          InstanceMethod("touch", &FileLock::Touch),
                                          InstanceMethod("release", &FileLock::Release),
                                          InstanceMethod("getFilePath", &FileLock::GetFilePath),
                                      });

    exports.Set("FileLock", func);
    return exports;
}

FileLock::FileLock(const Napi::CallbackInfo &info) : Napi::ObjectWrap<FileLock>(info)
{
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsString())
    {
        Napi::TypeError::New(env, "filePath must be a string").ThrowAsJavaScriptException();
        return;
    }
    this->m_sFilePath = info[0].As<Napi::String>().Utf8Value();
}

FileLock::~FileLock()
{
    this->Close();
}

void FileLock::Close()
{
#ifdef _WIN32
    if (this->m_hFileHandle != INVALID_HANDLE_VALUE)
    {
        CloseHandle(this->m_hFileHandle);
        this->m_hFileHandle = INVALID_HANDLE_VALUE;
    }
#else
    if (this->m_nFd >= 0)
    {
        flock(this->m_nFd, LOCK_UN);
        ::close(this->m_nFd);
        this->m_nFd = -1;
    }
#endif
    this->m_bLocked = false;
}

// Opens the file exclusively. Returns true and holds the handle on success; on
// failure returns false with errCode set to the platform error code
// (GetLastError / errno). Never throws.
bool FileLock::OpenHandle(bool allowRead, int &errCode)
{
    errCode = 0;

#ifdef _WIN32
    // Only Windows has share modes; on POSIX flock is advisory so allowRead is ignored.
    std::wstring wpath = Utf8ToWide(this->m_sFilePath);
    if (wpath.empty())
    {
        errCode = ERROR_INVALID_NAME;
        return false;
    }

    DWORD shareMode = allowRead ? FILE_SHARE_READ : 0;
    HANDLE hFile = CreateFileW(wpath.c_str(), GENERIC_READ | GENERIC_WRITE, shareMode, NULL,
                               OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (hFile == INVALID_HANDLE_VALUE)
    {
        errCode = static_cast<int>(GetLastError());
        return false;
    }
    this->m_hFileHandle = hFile;
#else
    (void)allowRead;
    int fd = ::open(this->m_sFilePath.c_str(), O_RDWR | O_CLOEXEC);
    if (fd < 0)
    {
        errCode = errno;
        return false;
    }
    if (flock(fd, LOCK_EX | LOCK_NB) != 0)
    {
        errCode = errno;
        ::close(fd); // don't leak the fd when the lock fails
        return false;
    }
    this->m_nFd = fd;
#endif

    this->m_bLocked = true;
    return true;
}

// open(allowRead = true) -> { ok: boolean, code: number }
//
// Holds the handle on success; returns the platform error code (GetLastError /
// errno) on failure. Never throws.
Napi::Value FileLock::Open(const Napi::CallbackInfo &info)
{
    Napi::Env env = info.Env();

    Napi::Object res = Napi::Object::New(env);
    res.Set("ok", Napi::Boolean::New(env, false));
    res.Set("code", Napi::Number::New(env, 0));

    if (this->m_bLocked)
    {
        // the handle is already held: treat as success (idempotent)
        res.Set("ok", Napi::Boolean::New(env, true));
        return res;
    }

    bool allowRead = info.Length() > 0 ? info[0].ToBoolean().Value() : true;
    int errCode = 0;
    if (!this->OpenHandle(allowRead, errCode))
    {
        res.Set("code", Napi::Number::New(env, static_cast<double>(errCode)));
        return res;
    }

    res.Set("ok", Napi::Boolean::New(env, true));
    return res;
}

Napi::Value FileLock::IsLocked(const Napi::CallbackInfo &info)
{
    return Napi::Boolean::New(info.Env(), this->m_bLocked);
}

Napi::Value FileLock::Size(const Napi::CallbackInfo &info)
{
    Napi::Env env = info.Env();
    if (!this->m_bLocked)
    {
        Napi::Error::New(env, "file is not locked").ThrowAsJavaScriptException();
        return env.Null();
    }

#ifdef _WIN32
    LARGE_INTEGER size;
    if (!GetFileSizeEx(this->m_hFileHandle, &size))
    {
        Napi::Error::New(env, ErrorMessage("Failed to get file size", static_cast<int>(GetLastError())))
            .ThrowAsJavaScriptException();
        return env.Null();
    }
    return Napi::Number::New(env, static_cast<double>(size.QuadPart));
#else
    struct stat st;
    if (fstat(this->m_nFd, &st) != 0)
    {
        Napi::Error::New(env, ErrorMessage("Failed to get file size", errno)).ThrowAsJavaScriptException();
        return env.Null();
    }
    return Napi::Number::New(env, static_cast<double>(st.st_size));
#endif
}

// readAt(offset, length) -> Buffer
Napi::Value FileLock::ReadAt(const Napi::CallbackInfo &info)
{
    Napi::Env env = info.Env();
    if (!this->m_bLocked)
    {
        Napi::Error::New(env, "file is not locked").ThrowAsJavaScriptException();
        return env.Null();
    }
    if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsNumber())
    {
        Napi::TypeError::New(env, "readAt(offset, length)").ThrowAsJavaScriptException();
        return env.Null();
    }

    int64_t offset = info[0].As<Napi::Number>().Int64Value();
    size_t length = static_cast<size_t>(info[1].As<Napi::Number>().Int64Value());
    if (offset < 0 || length == 0)
    {
        return Napi::Buffer<char>::New(env, 0);
    }

    std::vector<char> buf(length);
    size_t total = 0;

    while (total < length)
    {
        size_t want = (std::min)(length - total, kMaxTransfer);

#ifdef _WIN32
        LARGE_INTEGER li;
        li.QuadPart = offset + static_cast<int64_t>(total);
        if (!SetFilePointerEx(this->m_hFileHandle, li, NULL, FILE_BEGIN))
        {
            Napi::Error::New(env, ErrorMessage("Failed to seek", static_cast<int>(GetLastError())))
                .ThrowAsJavaScriptException();
            return env.Null();
        }
        DWORD got = 0;
        if (!ReadFile(this->m_hFileHandle, buf.data() + total, static_cast<DWORD>(want), &got, NULL))
        {
            Napi::Error::New(env, ErrorMessage("Failed to read", static_cast<int>(GetLastError())))
                .ThrowAsJavaScriptException();
            return env.Null();
        }
#else
        ssize_t got = pread(this->m_nFd, buf.data() + total, want,
                            static_cast<off_t>(offset + static_cast<int64_t>(total)));
        if (got < 0)
        {
            if (errno == EINTR)
            {
                continue;
            }
            Napi::Error::New(env, ErrorMessage("Failed to read", errno)).ThrowAsJavaScriptException();
            return env.Null();
        }
#endif
        if (got == 0)
        {
            break; // EOF
        }
        total += static_cast<size_t>(got);
    }

    return Napi::Buffer<char>::Copy(env, buf.data(), total);
}

// writeAt(offset, data) -> number (bytes written)
Napi::Value FileLock::WriteAt(const Napi::CallbackInfo &info)
{
    Napi::Env env = info.Env();
    if (!this->m_bLocked)
    {
        Napi::Error::New(env, "file is not locked").ThrowAsJavaScriptException();
        return env.Null();
    }
    if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsTypedArray())
    {
        Napi::TypeError::New(env, "writeAt(offset, data)").ThrowAsJavaScriptException();
        return env.Null();
    }

    int64_t offset = info[0].As<Napi::Number>().Int64Value();
    Napi::Uint8Array data = info[1].As<Napi::Uint8Array>();
    const uint8_t *ptr = data.Data();
    size_t length = data.ByteLength();
    size_t total = 0;

    while (total < length)
    {
        size_t want = (std::min)(length - total, kMaxTransfer);

#ifdef _WIN32
        LARGE_INTEGER li;
        li.QuadPart = offset + static_cast<int64_t>(total);
        if (!SetFilePointerEx(this->m_hFileHandle, li, NULL, FILE_BEGIN))
        {
            Napi::Error::New(env, ErrorMessage("Failed to seek", static_cast<int>(GetLastError())))
                .ThrowAsJavaScriptException();
            return env.Null();
        }
        DWORD written = 0;
        if (!WriteFile(this->m_hFileHandle, ptr + total, static_cast<DWORD>(want), &written, NULL))
        {
            Napi::Error::New(env, ErrorMessage("Failed to write", static_cast<int>(GetLastError())))
                .ThrowAsJavaScriptException();
            return env.Null();
        }
#else
        ssize_t written = pwrite(this->m_nFd, ptr + total, want,
                                 static_cast<off_t>(offset + static_cast<int64_t>(total)));
        if (written < 0)
        {
            if (errno == EINTR)
            {
                continue;
            }
            Napi::Error::New(env, ErrorMessage("Failed to write", errno)).ThrowAsJavaScriptException();
            return env.Null();
        }
#endif
        if (written == 0)
        {
            Napi::Error::New(env, "Failed to write: zero bytes written").ThrowAsJavaScriptException();
            return env.Null();
        }
        total += static_cast<size_t>(written);
    }

    return Napi::Number::New(env, static_cast<double>(total));
}

// truncate(size)
Napi::Value FileLock::Truncate(const Napi::CallbackInfo &info)
{
    Napi::Env env = info.Env();
    if (!this->m_bLocked)
    {
        Napi::Error::New(env, "file is not locked").ThrowAsJavaScriptException();
        return env.Null();
    }
    if (info.Length() < 1 || !info[0].IsNumber())
    {
        Napi::TypeError::New(env, "truncate(size)").ThrowAsJavaScriptException();
        return env.Null();
    }

    int64_t size = info[0].As<Napi::Number>().Int64Value();

#ifdef _WIN32
    LARGE_INTEGER li;
    li.QuadPart = size;
    if (!SetFilePointerEx(this->m_hFileHandle, li, NULL, FILE_BEGIN))
    {
        Napi::Error::New(env, ErrorMessage("Failed to seek", static_cast<int>(GetLastError())))
            .ThrowAsJavaScriptException();
        return env.Null();
    }
    if (!SetEndOfFile(this->m_hFileHandle))
    {
        Napi::Error::New(env, ErrorMessage("Failed to truncate", static_cast<int>(GetLastError())))
            .ThrowAsJavaScriptException();
        return env.Null();
    }
#else
    if (ftruncate(this->m_nFd, static_cast<off_t>(size)) != 0)
    {
        Napi::Error::New(env, ErrorMessage("Failed to truncate", errno)).ThrowAsJavaScriptException();
        return env.Null();
    }
#endif

    return env.Undefined();
}

// flush() —— FlushFileBuffers / fsync
Napi::Value FileLock::Flush(const Napi::CallbackInfo &info)
{
    Napi::Env env = info.Env();
    if (!this->m_bLocked)
    {
        Napi::Error::New(env, "file is not locked").ThrowAsJavaScriptException();
        return env.Null();
    }

#ifdef _WIN32
    if (!FlushFileBuffers(this->m_hFileHandle))
    {
        Napi::Error::New(env, ErrorMessage("Failed to flush", static_cast<int>(GetLastError())))
            .ThrowAsJavaScriptException();
        return env.Null();
    }
#else
    if (fsync(this->m_nFd) != 0)
    {
        Napi::Error::New(env, ErrorMessage("Failed to flush", errno)).ThrowAsJavaScriptException();
        return env.Null();
    }
#endif

    return env.Undefined();
}

// touch() - updates mtime
Napi::Value FileLock::Touch(const Napi::CallbackInfo &info)
{
    Napi::Env env = info.Env();
    if (!this->m_bLocked)
    {
        Napi::Error::New(env, "file is not locked").ThrowAsJavaScriptException();
        return env.Null();
    }

#ifdef _WIN32
    FILETIME now;
    GetSystemTimeAsFileTime(&now);
    if (!SetFileTime(this->m_hFileHandle, NULL, NULL, &now))
    {
        Napi::Error::New(env, ErrorMessage("Failed to touch", static_cast<int>(GetLastError())))
            .ThrowAsJavaScriptException();
        return env.Null();
    }
#else
    if (futimens(this->m_nFd, NULL) != 0)
    {
        Napi::Error::New(env, ErrorMessage("Failed to touch", errno)).ThrowAsJavaScriptException();
        return env.Null();
    }
#endif

    return env.Undefined();
}

// release() - closes the handle, idempotent
Napi::Value FileLock::Release(const Napi::CallbackInfo &info)
{
    this->Close();
    return info.Env().Undefined();
}

Napi::Value FileLock::GetFilePath(const Napi::CallbackInfo &info)
{
    return Napi::String::New(info.Env(), this->m_sFilePath);
}

Napi::Object InitAll(Napi::Env env, Napi::Object exports)
{
    return FileLock::Init(env, exports);
}

NODE_API_MODULE(file_lock, InitAll)
