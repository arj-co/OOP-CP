cmake_minimum_required(VERSION 3.15)
project(TCPChatApplication CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Compiler warning flags
if(MSVC)
    add_compile_options(/W4)
else()
    add_compile_options(-Wall -Wextra)
endif()

# Threading library
find_package(Threads REQUIRED)

# SQLite3 library for persistence
find_package(SQLite3 REQUIRED)
if(TARGET SQLite3::SQLite3)
    set(SQLITE_TARGET SQLite3::SQLite3)
else()
    set(SQLITE_TARGET SQLite::SQLite3)
endif()

# Password hashing for persistent accounts
find_path(ARGON2_INCLUDE_DIR NAMES argon2.h)
find_library(ARGON2_LIBRARY NAMES argon2 libargon2)
if(NOT ARGON2_INCLUDE_DIR OR NOT ARGON2_LIBRARY)
    message(FATAL_ERROR "Argon2 library and headers are required (install the platform Argon2 development package).")
endif()

# Platform-specific socket libraries
if(WIN32)
    set(PLATFORM_NETWORK_LIBS ws2_32 bcrypt)
else()
    set(PLATFORM_NETWORK_LIBS "")
endif()

# Shared common protocol and data structures
include_directories(common/include)

# Server executable target
add_executable(chat_server
    server/src/main.cpp
    server/src/server.cpp
    server/src/client_manager.cpp
    server/src/room_manager.cpp
    server/src/message_store.cpp
    server/src/logger.cpp
    server/src/secure_random.cpp
)
target_include_directories(chat_server PRIVATE server/include common/include ${ARGON2_INCLUDE_DIR})
target_link_libraries(chat_server PRIVATE Threads::Threads ${PLATFORM_NETWORK_LIBS} ${SQLITE_TARGET} ${ARGON2_LIBRARY})

# Client executable target
add_executable(chat_client
    client/src/main.cpp
    client/src/client.cpp
    client/src/chat_session.cpp
    client/src/sender.cpp
    client/src/receiver.cpp
)
target_include_directories(chat_client PRIVATE client/include common/include)
target_link_libraries(chat_client PRIVATE Threads::Threads ${PLATFORM_NETWORK_LIBS})
