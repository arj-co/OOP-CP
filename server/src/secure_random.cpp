#include "secure_random.h"

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>
#elif defined(__APPLE__)
#include <stdlib.h>
#else
#include <cerrno>
#include <sys/random.h>
#endif

bool secureRandomBytes(unsigned char* output, std::size_t size) {
    if (!output && size != 0) return false;
#ifdef _WIN32
    return BCryptGenRandom(nullptr, output, static_cast<ULONG>(size), BCRYPT_USE_SYSTEM_PREFERRED_RNG) == 0;
#elif defined(__APPLE__)
    arc4random_buf(output, size);
    return true;
#else
    std::size_t offset = 0;
    while (offset < size) {
        const ssize_t count = getrandom(output + offset, size - offset, 0);
        if (count < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        if (count == 0) return false;
        offset += static_cast<std::size_t>(count);
    }
    return true;
#endif
}
