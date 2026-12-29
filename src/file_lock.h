#ifndef FILE_LOCK_H
#define FILE_LOCK_H

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#include <fcntl.h>
#endif

#include <napi.h>
#include <string>

// FileLock
//
// 持有「以独占方式打开的文件句柄」，并允许调用方通过这个句柄读写。
//
// Windows: CreateFileW(GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ)
//          -> 其他进程只能只读打开；写、删除、改名都会被拒绝
// POSIX:   open(O_RDWR | O_CLOEXEC) + flock(LOCK_EX | LOCK_NB)
//
// 原生层只提供同步原语（open / readAt / writeAt / truncate / flush / touch /
// release），分块、fsync、close->reopen 等组合动作在 lib/index.js 里做。
class FileLock : public Napi::ObjectWrap<FileLock>
{
public:
    static Napi::Object Init(Napi::Env env, Napi::Object exports);

    explicit FileLock(const Napi::CallbackInfo &info);
    ~FileLock();

    Napi::Value Open(const Napi::CallbackInfo &info);
    Napi::Value Reopen(const Napi::CallbackInfo &info);
    Napi::Value IsLocked(const Napi::CallbackInfo &info);
    Napi::Value Size(const Napi::CallbackInfo &info);
    Napi::Value ReadAt(const Napi::CallbackInfo &info);
    Napi::Value WriteAt(const Napi::CallbackInfo &info);
    Napi::Value Truncate(const Napi::CallbackInfo &info);
    Napi::Value Flush(const Napi::CallbackInfo &info);
    Napi::Value Touch(const Napi::CallbackInfo &info);
    Napi::Value Release(const Napi::CallbackInfo &info);
    Napi::Value GetFilePath(const Napi::CallbackInfo &info);

private:
    void Close();
    bool OpenHandle(bool allowRead, int &errCode);

    bool m_bLocked = false;
    std::string m_sFilePath;

#ifdef _WIN32
    HANDLE m_hFileHandle = INVALID_HANDLE_VALUE;
#else
    int m_nFd = -1;
#endif
};

#endif
