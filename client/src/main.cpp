// main.cpp - Entry point for the chat client application.
// Prompts for the local server, account mode, username, and passphrase,
// performs the structured v1 authentication handshake, then starts chat.

#include "client.h"
#include "chat_session.h"
#include "sender.h"
#include "receiver.h"
#include "protocol.h"
#include "thread_compat.h"

#include <iostream>
#include <string>
#include <cctype>

#ifdef _WIN32
#include <conio.h>
#include <io.h>
#include <cstdio>
#else
#include <termios.h>
#include <unistd.h>
#endif

namespace {
std::string readPassword() {
    std::string password;
    std::cout << "Passphrase (input hidden): " << std::flush;
#ifdef _WIN32
    if (_isatty(_fileno(stdin)) == 0) {
        std::getline(std::cin, password);
        std::cout << std::endl;
        return password;
    }
    for (;;) {
        const int ch = _getch();
        if (ch == '\r' || ch == '\n') break;
        if (ch == 8) {
            if (!password.empty()) password.pop_back();
            continue;
        }
        if (ch >= 0 && ch != 0 && password.size() < 256) password.push_back(static_cast<char>(ch));
    }
#else
    termios oldSettings{};
    termios newSettings{};
    const bool canHide = tcgetattr(STDIN_FILENO, &oldSettings) == 0;
    if (canHide) {
        newSettings = oldSettings;
        newSettings.c_lflag &= static_cast<tcflag_t>(~ECHO);
        tcsetattr(STDIN_FILENO, TCSAFLUSH, &newSettings);
    }
    std::getline(std::cin, password);
    if (canHide) {
        tcsetattr(STDIN_FILENO, TCSAFLUSH, &oldSettings);
    }
#endif
    std::cout << std::endl;
    return password;
}
}

int main() {
    std::cout << "================================" << std::endl;
    std::cout << "TCP CHAT CLIENT" << std::endl;
    std::cout << "================================" << std::endl << std::endl;

    std::string ip_input;
    std::cout << "Server IP: ";
    if (!std::getline(std::cin, ip_input) || ip_input.empty()) {
        ip_input = "127.0.0.1";
    }

    std::string port_input;
    std::cout << "Server Port: ";
    int port = 8080;
    if (std::getline(std::cin, port_input) && !port_input.empty()) {
        try {
            port = std::stoi(port_input);
        } catch (...) {
            std::cerr << "[Warning] Invalid port entered. Defaulting to 8080." << std::endl;
            port = 8080;
        }
    }

    Client client;
    client.set_server_info(ip_input, port);
    ChatSession session(client);

    std::string mode_input;
    std::cout << "[L]og in or [C]reate account? (L): ";
    std::getline(std::cin, mode_input);
    const bool create_account = !mode_input.empty() &&
        (std::tolower(static_cast<unsigned char>(mode_input[0])) == 'c');

    constexpr int MAX_AUTH_ATTEMPTS = 5;
    bool authentication_successful = false;

    for (int attempt = 1; attempt <= MAX_AUTH_ATTEMPTS; ++attempt) {
        if (!client.is_connected()) {
            std::cout << "Connecting to server..." << std::endl;
            if (!client.connect_to_server()) {
                std::cerr << "[Error] Failed to connect to server at " << ip_input << ":" << port << std::endl;
                return 1;
            }
            std::cout << "Connected to server." << std::endl;
        }

        if (attempt == 1) {
            std::cout << "Username: ";
        } else {
            std::cout << "Username (attempt " << attempt << " of " << MAX_AUTH_ATTEMPTS << "): ";
        }

        std::string username_input;
        if (!std::getline(std::cin, username_input)) {
            std::cout << "\nInput closed. Exiting." << std::endl;
            client.disconnect();
            return 0;
        }

        std::string password_input = readPassword();
        std::string detail;
        ChatSession::RegistrationOutcome outcome = session.authenticateUser(
            username_input, password_input, create_account, detail);
        if (outcome == ChatSession::RegistrationOutcome::Success) {
            authentication_successful = true;
            std::cout << (create_account ? "Account created" : "Signed in")
                      << ". Welcome, " << session.username() << "." << std::endl << std::endl;
            break;
        }

        if (outcome == ChatSession::RegistrationOutcome::UsernameTaken) {
            std::cerr << "[Error] That username is unavailable." << std::endl;
        } else if (outcome == ChatSession::RegistrationOutcome::InvalidUsername) {
            std::cerr << "[Error] Username '" << username_input << "' is invalid." << std::endl;
            std::cerr << "Rules: 1-" << protocol::MAX_USERNAME_LENGTH
                      << " characters, alphanumeric (a-z, A-Z, 0-9), underscores (_), and hyphens (-) only." << std::endl;
        } else if (outcome == ChatSession::RegistrationOutcome::ConnectionFailed) {
            std::cerr << "[Error] Server disconnected during sign-in." << std::endl;
            client.disconnect();
            return 1;
        } else if (outcome == ChatSession::RegistrationOutcome::InvalidCredentials) {
            std::cerr << "[Error] Username or passphrase is incorrect, or this account is already signed in." << std::endl;
        } else if (outcome == ChatSession::RegistrationOutcome::PasswordPolicy) {
            std::cerr << "[Error] Account passphrases must contain at least 8 UTF-8 bytes." << std::endl;
        } else if (outcome == ChatSession::RegistrationOutcome::Throttled) {
            std::cerr << "[Error] Too many attempts. Wait 30 seconds and try again." << std::endl;
        } else {
            std::cerr << "[Error] Authentication failed";
            if (!detail.empty()) {
                std::cerr << ": " << detail;
            }
            std::cerr << std::endl;
        }

        client.disconnect();
        if (attempt == MAX_AUTH_ATTEMPTS) {
            std::cerr << "[Error] Maximum sign-in attempts (" << MAX_AUTH_ATTEMPTS
                      << ") reached. Exiting." << std::endl;
            return 1;
        }
    }

    if (!authentication_successful) {
        return 1;
    }

    std::cout << "----------------------------------------" << std::endl;
    std::cout << "Type a message, or /help to see all commands." << std::endl;
    std::cout << "Use " << protocol::CMD_QUIT << " to exit." << std::endl;
    std::cout << "----------------------------------------" << std::endl << std::endl;

    session.start();

    Receiver receiver(client, session);
    Sender sender(client, session);

    // Launch independent receiver thread
    ChatThread receiver_thread([&receiver]() {
        receiver.start();
    });

    // Launch independent sender thread
    ChatThread sender_thread([&sender]() {
        sender.start();
    });

    // Wait for sender to finish (/quit, stream closure, or disconnect)
    if (sender_thread.joinable()) {
        sender_thread.join();
    }

    // Stop both workers and close the socket, unblocking the receiver if needed.
    session.stop();
    receiver.stop();
    client.disconnect();

    if (receiver_thread.joinable()) {
        receiver_thread.join();
    }

    std::cout << "Disconnected from server." << std::endl;
    return 0;
}
