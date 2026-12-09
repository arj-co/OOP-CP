#pragma once

#include <cstddef>

// Fills the supplied buffer using the operating system's cryptographically
// secure random number generator. Returns false if the OS call fails.
bool secureRandomBytes(unsigned char* output, std::size_t size);
