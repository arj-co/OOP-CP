// server.cpp - Implementation of the Server class for cross-platform TCP chat.
// Handles TCP socket creation, binding, listening, and concurrent client handling with dedicated worker threads.

#include "server.h"
#include "protocol.h"
#include "protocol_message.h"
#include "net_compat.h"

#include <iostream>
#include <cstring>
#include <cstdint>
#include <chrono>
#include <mutex>
#include <unordered_map>

namespace {
class AuthThrottle {
public:
    bool isBlocked(const std::string& address) {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = attempts_.find(address);
        if (it == attempts_.end()) return false;
        const auto now = std::chrono::steady_clock::now();
        if (it->second.blockedUntil > now) return true;
        if (now - it->second.windowStart >= std::chrono::minutes(1)) {
            attempts_.erase(it);
            return false;
        }
        if (it->second.blockedUntil != std::chrono::steady_clock::time_point{} &&
            it->second.blockedUntil <= now) {
            it->second.blockedUntil = {};
            it->second.failures = 0;
        }
        return false;
    }

    void recordFailure(const std::string& address) {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto now = std::chrono::steady_clock::now();
        if (attempts_.size() > 4096) {
            for (auto it = attempts_.begin(); it != attempts_.end();) {
                const bool expired = now - it->second.windowStart >= std::chrono::minutes(1) &&
                    it->second.blockedUntil <= now;
                if (expired) it = attempts_.erase(it);
                else ++it;
            }
        }
        auto& item = attempts_[address];
        if (now - item.windowStart >= std::chrono::minutes(1)) {
            item = AttemptWindow{};
            item.windowStart = now;
        }
        if (++item.failures >= 5) {
            item.blockedUntil = now + std::chrono::seconds(30);
        }
    }

    void clear(const std::string& address) {
        std::lock_guard<std::mutex> lock(mutex_);
        attempts_.erase(address);
    }

private:
    struct AttemptWindow {
        std::chrono::steady_clock::time_point windowStart{std::chrono::steady_clock::now()};
        std::chrono::steady_clock::time_point blockedUntil{};
        unsigned int failures{0};
    };
    std::mutex mutex_;
    std::unordered_map<std::string, AttemptWindow> attempts_;
};

AuthThrottle g_authThrottle;

void eraseSecret(std::string& secret) noexcept {
    volatile char* bytes = secret.empty() ? nullptr : secret.data();
    for (std::size_t i = 0; i < secret.size(); ++i) bytes[i] = 0;
    secret.clear();
}

class SecretWiper {
public:
    explicit SecretWiper(std::string& value) : value_(value) {}
    ~SecretWiper() { eraseSecret(value_); }

private:
    std::string& value_;
};

bool isIpLiteral(const std::string& address) {
    in_addr ipv4{};
    in6_addr ipv6{};
    return inet_pton(AF_INET, address.c_str(), &ipv4) == 1 ||
           inet_pton(AF_INET6, address.c_str(), &ipv6) == 1;
}
}

Server::Server(int port, std::string dbPath)
    : m_port(port),
      m_serverSocket(INVALID_SOCKET),
      m_logger("logs/chat.log"),
      m_clientManager(&m_logger),
      m_roomManager(),
      m_messageStore(std::move(dbPath)),
      m_isRunning(false),
      m_netInitialized(false)
{
    std::memset(&m_serverAddr, 0, sizeof(m_serverAddr));
}

Server::~Server() {
    cleanup();
}

bool Server::start() {
    std::cout << "================================\n";
    std::cout << "        TCP CHAT SERVER         \n";
    std::cout << "================================\n" << std::endl;

    m_logger.info("Server starting.");

    // Step 0: Initialize SQLite message store
    std::string dbErr;
    if (!m_messageStore.init(dbErr)) {
        m_logger.error("Failed to initialize message store: " + dbErr);
        cleanup();
        return false;
    }
    m_messageSequence.store(m_messageStore.getLastId());
    m_roomManager.initNextInstanceId(m_messageStore.getLastRoomInstanceId() + 1);
    m_logger.info("Message store initialized (last_id: " + std::to_string(m_messageStore.getLastId()) +
                  ", last_room_instance: " + std::to_string(m_messageStore.getLastRoomInstanceId()) + ").");

    // Step 1: Create socket and configure address structure
    if (!initializeSocket()) {
        m_logger.error("Failed to initialize server socket.");
        cleanup();
        return false;
    }
    m_logger.info("Server socket created.");

    // Step 2: Bind socket to IP address and port
    if (!bindSocket()) {
        m_logger.error("Failed to bind socket to port " + std::to_string(m_port) + ".");
        cleanup();
        return false;
    }
    m_logger.info("Server bound to port " + std::to_string(m_port) + ".");

    // Step 3: Put socket into listening state
    if (!startListening()) {
        m_logger.error("Failed to start listening on port " + std::to_string(m_port) + ".");
        cleanup();
        return false;
    }
    m_logger.info("Server listening on port " + std::to_string(m_port) + ".");

    m_isRunning = true;
    return true;
}

bool Server::acceptClient() {
    if (!m_isRunning || m_serverSocket == INVALID_SOCKET) {
        m_logger.error("Server is not listening. Cannot accept connections.");
        return false;
    }

    std::cout << "Waiting for client connection..." << std::endl;

    sockaddr_in clientAddr;
    socklen_t clientAddrLen = sizeof(clientAddr);
    std::memset(&clientAddr, 0, sizeof(clientAddr));

    // accept() blocks until an incoming connection arrives on the listening socket
    SOCKET clientSocket = accept(m_serverSocket, reinterpret_cast<SOCKADDR*>(&clientAddr), &clientAddrLen);
    if (clientSocket == INVALID_SOCKET) {
        int err = netGetLastError();
        // If the server was stopped (e.g., via signal handler closing m_serverSocket), exit cleanly
        if (!m_isRunning || netIsInterrupted(err) || netIsBadSocket(err)) {
            return false;
        }
        if (netIsConnAbortedOrReset(err)) {
            return true; // Transient client disconnect before accept completed; keep accepting
        }
        m_logger.error("accept() failed with error code: " + std::to_string(err));
        return true;
    }

    // Extract client IP and port for reporting
    char ipBuffer[INET_ADDRSTRLEN] = {0};
    if (inet_ntop(AF_INET, &(clientAddr.sin_addr), ipBuffer, sizeof(ipBuffer)) == nullptr) {
        std::strncpy(ipBuffer, "Unknown", sizeof(ipBuffer) - 1);
    }
    int clientPort = ntohs(clientAddr.sin_port);
    std::string clientEndpoint = std::string(ipBuffer) + ":" + std::to_string(clientPort);

    m_logger.info("Client connected: " + clientEndpoint);

    // Spawn and track a dedicated worker thread for this accepted client connection.
    auto doneFlag = std::make_shared<std::atomic<bool>>(false);
    auto isClosed = std::make_shared<std::atomic<bool>>(false);
    std::thread clientThread([this, clientSocket, clientAddr, doneFlag, isClosed]() {
        handleClient(clientSocket, clientAddr, isClosed);
        doneFlag->store(true);
    });

    {
        std::lock_guard<std::mutex> lock(m_threadsMutex);
        // Clean up previously completed worker records
        for (auto it = m_workers.begin(); it != m_workers.end(); ) {
            if (it->done->load() && it->th.joinable()) {
                it->th.join();
                it = m_workers.erase(it);
            } else {
                ++it;
            }
        }
        m_workers.push_back({std::move(clientThread), doneFlag, clientSocket, isClosed});
    }

    return true;
}

void Server::handleClient(SOCKET clientSocket, sockaddr_in clientAddr, std::shared_ptr<std::atomic<bool>> isClosed) {
    char ipBuffer[INET_ADDRSTRLEN] = {0};
    if (inet_ntop(AF_INET, &(clientAddr.sin_addr), ipBuffer, sizeof(ipBuffer)) == nullptr) {
        std::strncpy(ipBuffer, "Unknown", sizeof(ipBuffer) - 1);
    }
    int clientPort = ntohs(clientAddr.sin_port);
    std::string clientEndpoint = std::string(ipBuffer) + ":" + std::to_string(clientPort);
    const std::string remoteHost = ipBuffer;

    std::string receiveBuffer;
    bool isRegistered = false;
    std::string registeredUsername;
    int64_t registeredUserId = 0;
    bool userRequestedQuit = false;
    protocol::ProtocolVersion clientProto = protocol::ProtocolVersion::LEGACY_V0;
    ClientInfo myClientInfo;

    constexpr size_t RAW_BUFFER_SIZE = 1024;
    char rawBuffer[RAW_BUFFER_SIZE];

    // Continuously read network stream from this client socket
    while (m_isRunning) {
        int bytesReceived = recv(clientSocket, rawBuffer, sizeof(rawBuffer), 0);

        if (bytesReceived > 0) {
            receiveBuffer.append(rawBuffer, bytesReceived);

            // Extract and process all complete newline-delimited messages from the stream
            size_t newlinePos;
            bool shouldExit = false;

            while ((newlinePos = receiveBuffer.find(protocol::DELIMITER)) != std::string::npos) {
                size_t wireSize = newlinePos + 1;
                std::string line = receiveBuffer.substr(0, newlinePos);
                receiveBuffer.erase(0, newlinePos + 1);

                // Strip trailing carriage return if present
                if (!line.empty() && line.back() == '\r') {
                    line.pop_back();
                }

                // Check message size limit (MAX_MESSAGE_SIZE includes the wire delimiter).
                if (wireSize > protocol::MAX_MESSAGE_SIZE) {
                    if (!isRegistered) {
                        m_logger.warning("Client registration rejected: message exceeds MAX_MESSAGE_SIZE (" + std::to_string(wireSize) + " > " + std::to_string(protocol::MAX_MESSAGE_SIZE) + ") (" + clientEndpoint + ")");
                        if (protocol::StructuredMessage::isAttemptedStructured(line)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MESSAGE_TOO_LARGE, "Message exceeds MAX_MESSAGE_SIZE");
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), clientEndpoint, &m_logger);
                        } else {
                            std::string resp = std::string(protocol::RESP_ERR_INVALID_USERNAME) + protocol::DELIMITER;
                            ClientManager::sendAll(clientSocket, resp, clientEndpoint, &m_logger);
                        }
                        shouldExit = true;
                        break;
                    } else {
                        m_logger.warning("Rejected oversized message (" + std::to_string(wireSize) + " bytes) from " + registeredUsername);
                        if (clientProto == protocol::ProtocolVersion::STRUCTURED_V1) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MESSAGE_TOO_LARGE, "Message exceeds MAX_MESSAGE_SIZE");
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                        }
                        continue;
                    }
                }

                // The first frame must authenticate a structured account or start a legacy guest session.
                if (!isRegistered) {
                    if (protocol::StructuredMessage::isAttemptedStructured(line)) {
                        // Structured Protocol (v1) Registration
                        clientProto = protocol::ProtocolVersion::STRUCTURED_V1;
                        SecretWiper wipeStructuredLine(line);
                        protocol::StructuredMessage reqMsg;
                        SecretWiper wipePassword(reqMsg.password);
                        std::string parseErr;
                        if (!protocol::StructuredMessage::deserialize(line, reqMsg, parseErr)) {
                            m_logger.warning("Structured registration rejected: JSON parse error (" + parseErr + ") from " + clientEndpoint);
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, "Malformed JSON registration: " + parseErr);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), clientEndpoint, &m_logger);
                            shouldExit = true;
                            break;
                        }
                        eraseSecret(line);

                        if (reqMsg.version != protocol::CURRENT_VERSION) {
                            m_logger.warning("Structured registration rejected: unsupported version " + std::to_string(reqMsg.version) + " from " + clientEndpoint);
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_UNSUPPORTED_VERSION, "Unsupported protocol version", reqMsg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), clientEndpoint, &m_logger);
                            shouldExit = true;
                            break;
                        }

                        if (reqMsg.type != protocol::TYPE_ACCOUNT_REGISTER_REQ && reqMsg.type != protocol::TYPE_LOGIN_REQ) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_AUTH_REQUIRED, "Create an account or log in before using chat", reqMsg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), clientEndpoint, &m_logger);
                            shouldExit = true;
                            break;
                        }
                        const std::string authAddress = isIpLiteral(reqMsg.clientIp)
                            ? reqMsg.clientIp : remoteHost;
                        if (g_authThrottle.isBlocked(authAddress)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_LOGIN_THROTTLED, "Too many attempts. Wait 30 seconds and try again.", reqMsg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), clientEndpoint, &m_logger);
                            shouldExit = true;
                            break;
                        }
                        std::string validationError;
                        if (!reqMsg.validate(validationError)) {
                            const bool badName = !protocol::isValidUsername(reqMsg.username);
                            const bool badPassword = reqMsg.password.empty() || reqMsg.password.size() > 256 ||
                                (reqMsg.type == protocol::TYPE_ACCOUNT_REGISTER_REQ && reqMsg.password.size() < 8);
                            const bool isAccountCreation = reqMsg.type == protocol::TYPE_ACCOUNT_REGISTER_REQ;
                            const std::string errorCode = badName ? std::string(protocol::ERR_INVALID_USERNAME)
                                : (badPassword ? (isAccountCreation ? std::string(protocol::ERR_PASSWORD_POLICY)
                                                                   : std::string(protocol::ERR_INVALID_CREDENTIALS))
                                               : std::string(protocol::ERR_MALFORMED_MESSAGE));
                            eraseSecret(reqMsg.password);
                            auto errResp = protocol::StructuredMessage::createError(errorCode, validationError, reqMsg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), clientEndpoint, &m_logger);
                            shouldExit = true;
                            break;
                        }

                        const bool isAccountCreation = reqMsg.type == protocol::TYPE_ACCOUNT_REGISTER_REQ;
                        std::string username;
                        int64_t userId = 0;
                        std::string storeErr;
                        AccountResult accountResult = isAccountCreation
                            ? m_messageStore.createAccount(reqMsg.username, reqMsg.password, userId, username, storeErr)
                            : m_messageStore.authenticate(reqMsg.username, reqMsg.password, userId, username, storeErr);
                        if (accountResult != AccountResult::SUCCESS) {
                            g_authThrottle.recordFailure(authAddress);
                            std::string errorCode;
                            std::string errorDetail;
                            if (accountResult == AccountResult::USERNAME_TAKEN) {
                                errorCode = std::string(protocol::ERR_USERNAME_TAKEN);
                                errorDetail = "That username is unavailable";
                            } else if (accountResult == AccountResult::INVALID_USERNAME) {
                                errorCode = std::string(protocol::ERR_INVALID_USERNAME);
                                errorDetail = "Username must be 1–32 letters, digits, '_' or '-'";
                            } else if (accountResult == AccountResult::INVALID_PASSWORD) {
                                errorCode = std::string(protocol::ERR_PASSWORD_POLICY);
                                errorDetail = "Password must be 8–256 UTF-8 bytes";
                            } else if (!isAccountCreation && (accountResult == AccountResult::INVALID_CREDENTIALS ||
                                                              accountResult == AccountResult::USERNAME_TAKEN)) {
                                errorCode = std::string(protocol::ERR_INVALID_CREDENTIALS);
                                errorDetail = "Username or password is incorrect";
                            } else {
                                errorCode = std::string(protocol::ERR_STORAGE_ERROR);
                                errorDetail = "Unable to complete account request";
                                m_logger.error("Account operation failed from " + clientEndpoint + ": " + storeErr);
                            }
                            auto errResp = protocol::StructuredMessage::createError(errorCode, errorDetail, reqMsg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), clientEndpoint, &m_logger);
                            shouldExit = true;
                            break;
                        }

                        RegistrationResult res = m_clientManager.registerClient(
                            clientSocket, username, clientAddr, isClosed,
                            protocol::ProtocolVersion::STRUCTURED_V1, userId);
                        if (res != RegistrationResult::SUCCESS) {
                            g_authThrottle.recordFailure(authAddress);
                            const std::string errorCode = isAccountCreation
                                ? std::string(protocol::ERR_USERNAME_TAKEN)
                                : std::string(protocol::ERR_INVALID_CREDENTIALS);
                            const std::string detail = isAccountCreation
                                ? "That username is unavailable"
                                : "Username or password is incorrect";
                            auto errResp = protocol::StructuredMessage::createError(errorCode, detail, reqMsg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), clientEndpoint, &m_logger);
                            shouldExit = true;
                            break;
                        }

                        isRegistered = true;
                        g_authThrottle.clear(authAddress);
                        registeredUsername = username;
                        registeredUserId = userId;
                        m_clientManager.getClientInfo(clientSocket, myClientInfo);
                        const std::string ackType = isAccountCreation
                            ? std::string(protocol::TYPE_ACCOUNT_REGISTER_ACK)
                            : std::string(protocol::TYPE_LOGIN_ACK);
                        auto ack = protocol::StructuredMessage::createAccountAck(
                            ackType, registeredUserId, registeredUsername, reqMsg.id);
                        if (!ClientManager::sendAll(clientSocket, ack.serializeWire(), registeredUsername, &m_logger)) {
                            m_logger.error("Failed to send authentication acknowledgement to " + registeredUsername);
                            shouldExit = true;
                            break;
                        }
                        if (!m_clientManager.activateClient(clientSocket)) {
                            m_logger.error("Failed to activate authenticated client " + registeredUsername);
                            shouldExit = true;
                            break;
                        }

                        m_logger.info(std::string(isAccountCreation ? "Account created and logged in: " : "User logged in: ") +
                                      registeredUsername + " (" + clientEndpoint + ")");
                        m_logger.info("User joined: " + registeredUsername);

                        // Broadcast join notification to all other clients
                        int64_t nowSec = std::chrono::duration_cast<std::chrono::seconds>(
                            std::chrono::system_clock::now().time_since_epoch()).count();
                        std::string legacyJoin = std::string(protocol::PREFIX_SYSTEM) + " " + registeredUsername + " has joined the chat.";
                        auto structJoin = protocol::StructuredMessage::createSystemEvent(
                            protocol::EVENT_JOIN, registeredUsername, legacyJoin, nowSec);
                        // Presence is per account: only the first device announces a join.
                        if (m_clientManager.countClientsByUsername(registeredUsername) <= 1) {
                            m_clientManager.broadcastStructured(structJoin, legacyJoin, clientSocket);
                        }

                        continue;
                    } else {
                        // Legacy v0 is accepted only as a server-assigned guest for public chat.
                        clientProto = protocol::ProtocolVersion::LEGACY_V0;
                        static std::atomic<uint64_t> guestSequence{0};
                        const std::string guestName = "Guest-" + std::to_string(++guestSequence);
                        RegistrationResult res = m_clientManager.registerClient(
                            clientSocket, guestName, clientAddr, isClosed, protocol::ProtocolVersion::LEGACY_V0, 0);

                        if (res == RegistrationResult::INVALID_USERNAME) {
                            m_logger.warning("Legacy guest registration rejected from " + clientEndpoint);
                            std::string resp = std::string(protocol::RESP_ERR_INVALID_USERNAME) + protocol::DELIMITER;
                            ClientManager::sendAll(clientSocket, resp, clientEndpoint, &m_logger);
                            shouldExit = true;
                            break;
                        }
                        else if (res == RegistrationResult::DUPLICATE_USERNAME) {
                            m_logger.warning("Legacy guest registration rejected from " + clientEndpoint);
                            std::string resp = std::string(protocol::RESP_ERR_USERNAME_TAKEN) + protocol::DELIMITER;
                            ClientManager::sendAll(clientSocket, resp, clientEndpoint, &m_logger);
                            shouldExit = true;
                            break;
                        }
                        else if (res != RegistrationResult::SUCCESS) {
                            m_logger.error("Failed to register legacy guest (" + clientEndpoint + ")");
                            std::string resp = std::string(protocol::RESP_ERR_INVALID_USERNAME) + protocol::DELIMITER;
                            ClientManager::sendAll(clientSocket, resp, clientEndpoint, &m_logger);
                            shouldExit = true;
                            break;
                        }

                        // Registration succeeded (pending activation)
                        isRegistered = true;
                        registeredUsername = guestName;
                        m_clientManager.getClientInfo(clientSocket, myClientInfo);

                        // Send OK acknowledgement directly to the registering client
                        std::string okResp = std::string(protocol::RESP_OK) + protocol::DELIMITER;
                        if (!ClientManager::sendAll(clientSocket, okResp, registeredUsername, &m_logger)) {
                            m_logger.error("Failed to send OK response to " + registeredUsername);
                            shouldExit = true;
                            break;
                        }

                        if (!m_clientManager.activateClient(clientSocket)) {
                            m_logger.error("Failed to activate legacy client " + registeredUsername);
                            shouldExit = true;
                            break;
                        }

                        m_logger.info("User registered (Legacy v0): " + registeredUsername + " (" + clientEndpoint + ")");
                        m_logger.info("User joined: " + registeredUsername);

                        // Broadcast join notification to all other connected clients
                        int64_t nowSec = std::chrono::duration_cast<std::chrono::seconds>(
                            std::chrono::system_clock::now().time_since_epoch()).count();
                        std::string legacyJoin = std::string(protocol::PREFIX_SYSTEM) + " " + registeredUsername + " has joined the chat.";
                        auto structJoin = protocol::StructuredMessage::createSystemEvent(
                            protocol::EVENT_JOIN, registeredUsername, legacyJoin, nowSec);
                        m_clientManager.broadcastStructured(structJoin, legacyJoin, clientSocket);

                        continue;
                    }
                }

                // Handle post-registration messages
                if (clientProto == protocol::ProtocolVersion::STRUCTURED_V1) {
                    if (!protocol::StructuredMessage::isAttemptedStructured(line)) {
                        m_logger.warning("Malformed message from " + registeredUsername + ": expected JSON object");
                        auto errResp = protocol::StructuredMessage::createError(
                            protocol::ERR_MALFORMED_MESSAGE, "Expected JSON object");
                        ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                        continue;
                    }

                    protocol::StructuredMessage msg;
                    std::string parseErr;
                    if (!protocol::StructuredMessage::deserialize(line, msg, parseErr)) {
                        m_logger.warning("JSON parse error from " + registeredUsername + ": " + parseErr);
                        auto errResp = protocol::StructuredMessage::createError(
                            protocol::ERR_MALFORMED_MESSAGE, "Failed to parse JSON: " + parseErr);
                        ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                        continue;
                    }

                    if (msg.version != protocol::CURRENT_VERSION) {
                        auto errResp = protocol::StructuredMessage::createError(
                            protocol::ERR_UNSUPPORTED_VERSION, "Unsupported protocol version", msg.id);
                        ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                        continue;
                    }

                    if (msg.type == protocol::TYPE_DISCONNECT_REQ) {
                        userRequestedQuit = true;
                        shouldExit = true;
                        break;
                    }
                    else if (msg.type == protocol::TYPE_MSG_SEND) {
                        if (msg.content.empty() && !msg.attachment.hasId()) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_EMPTY_MESSAGE, "Message content cannot be empty", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        protocol::AttachmentMetadata verifiedAtt;
                        if (msg.attachment.hasId()) {
                            int64_t upId = 0, tgtId = 0;
                            std::string attErr;
                            if (!m_messageStore.getAttachment(msg.attachment.attachmentId, verifiedAtt, upId, tgtId, attErr) ||
                                upId != registeredUserId) {
                                auto errResp = protocol::StructuredMessage::createError(
                                    protocol::ERR_INVALID_ATTACHMENT, "Attachment not found or not owned by sender", msg.id);
                                ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                                continue;
                            }
                            verifiedAtt.storagePath.clear();
                        }

                        int64_t nowSec = std::chrono::duration_cast<std::chrono::seconds>(
                            std::chrono::system_clock::now().time_since_epoch()).count();

                        // Enforce wire-size constraint before commit
                        auto previewBroadcast = protocol::StructuredMessage::createMsgBroadcast(
                            registeredUsername, msg.content, "msg-preview", nowSec, msg.to, msg.room);
                        previewBroadcast.attachment = verifiedAtt;
                        if (previewBroadcast.serializeWire().size() > protocol::MAX_MESSAGE_SIZE) {
                            m_logger.warning("Message from " + registeredUsername + " rejected: serialized envelope exceeds MAX_MESSAGE_SIZE");
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MESSAGE_TOO_LARGE,
                                "Serialized message envelope exceeds MAX_MESSAGE_SIZE wire limit",
                                msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        // Persist to SQLite BEFORE sending ACK or broadcasting
                        std::string msgId;
                        std::string storeErr;
                        if (!m_messageStore.storePublicMessage(registeredUsername, registeredUserId, msg.content, nowSec, msgId, storeErr, verifiedAtt.attachmentId)) {
                            m_logger.error("Failed to persist public message from " + registeredUsername + ": " + storeErr);
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_STORAGE_ERROR, "Failed to persist message", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        // Prepare structured broadcast envelope with durable msgId
                        auto structBroadcast = protocol::StructuredMessage::createMsgBroadcast(
                            registeredUsername, msg.content, msgId, nowSec, msg.to, msg.room);
                        structBroadcast.attachment = verifiedAtt;

                        // Send msg_ack to sender
                        auto ack = protocol::StructuredMessage::createMsgAck(msgId, msg.id);
                        ack.attachment = verifiedAtt;
                        ClientManager::sendAll(clientSocket, ack.serializeWire(), registeredUsername, &m_logger);

                        // Never write message bodies or attachment names into server logs.
                        std::string logText = verifiedAtt.hasId()
                            ? ("[Attachment: " + verifiedAtt.filename + "]" + (msg.content.empty() ? "" : " " + msg.content))
                            : msg.content;

                        // Broadcast chat message to all other connected clients
                        std::string legacyBroadcast = "[" + registeredUsername + "]: " + logText;
                        m_clientManager.broadcastStructured(structBroadcast, legacyBroadcast, clientSocket);
                    }
                    else if (msg.type == protocol::TYPE_USER_LIST_REQ) {
                        // Check validation errors (e.g. negative page or limit)
                        std::string valErr;
                        if (!msg.validate(valErr)) {
                            m_logger.warning("Invalid user_list_req from " + registeredUsername + ": " + valErr);
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, valErr, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        // Snapshot active registered usernames under mutex (no network I/O under mutex)
                        std::vector<std::string> activeUsers = m_clientManager.getOnlineUsernames();

                        int page = (msg.page > 0) ? msg.page : 1;
                        int limit = (msg.limit > 0) ? msg.limit : protocol::DEFAULT_USER_LIST_LIMIT;
                        if (limit > protocol::MAX_USER_LIST_LIMIT) {
                            limit = protocol::MAX_USER_LIST_LIMIT;
                        }

                        int totalUsers = static_cast<int>(activeUsers.size());
                        int totalPages = (totalUsers + limit - 1) / limit;
                        if (totalPages < 1) totalPages = 1;

                        std::vector<std::string> pageUsers;
                        int startIndex = (page - 1) * limit;
                        if (startIndex < totalUsers) {
                            int endIndex = std::min(startIndex + limit, totalUsers);
                            for (int i = startIndex; i < endIndex; ++i) {
                                pageUsers.push_back(activeUsers[i]);
                            }
                        }

                        auto resp = protocol::StructuredMessage::createUserListResp(
                            pageUsers, totalUsers, page, totalPages, msg.id);

                        // Enforce wire limit
                        if (resp.serializeWire().size() > protocol::MAX_MESSAGE_SIZE) {
                            m_logger.warning("user_list_resp exceeds MAX_MESSAGE_SIZE (" +
                                             std::to_string(resp.serializeWire().size()) + " > " +
                                             std::to_string(protocol::MAX_MESSAGE_SIZE) + ") for " + registeredUsername);
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MESSAGE_TOO_LARGE,
                                "User list response exceeds wire limit; please request with a smaller page limit",
                                msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        ClientManager::sendAll(clientSocket, resp.serializeWire(), registeredUsername, &m_logger);
                    }
                    else if (msg.type == protocol::TYPE_MSG_DIRECT_REQ) {
                        std::string valErr;
                        if (!msg.validate(valErr)) {
                            m_logger.warning("Invalid msg_direct_req from " + registeredUsername + ": " + valErr);
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, valErr, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        if (!protocol::isValidUsername(msg.to)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_INVALID_USERNAME, "Invalid recipient username format", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        if (protocol::equalsIgnoreCase(registeredUsername, msg.to)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_CANNOT_MESSAGE_SELF, "Cannot send direct message to yourself", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        ClientInfo recipientInfo;
                        if (!m_clientManager.getClientByUsername(msg.to, recipientInfo)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_RECIPIENT_NOT_FOUND, "Recipient '" + msg.to + "' is offline or does not exist", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        if (recipientInfo.protocolVersion != protocol::ProtocolVersion::STRUCTURED_V1) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_RECIPIENT_NOT_FOUND, "Recipient does not support private messaging", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        protocol::AttachmentMetadata verifiedAtt;
                        if (msg.attachment.hasId()) {
                            int64_t upId = 0, tgtId = 0;
                            std::string attErr;
                            if (!m_messageStore.getAttachment(msg.attachment.attachmentId, verifiedAtt, upId, tgtId, attErr) ||
                                upId != registeredUserId) {
                                auto errResp = protocol::StructuredMessage::createError(
                                    protocol::ERR_INVALID_ATTACHMENT, "Attachment not found or not owned by sender", msg.id);
                                ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                                continue;
                            }
                            verifiedAtt.storagePath.clear();
                        }

                        int64_t nowSec = std::chrono::duration_cast<std::chrono::seconds>(
                            std::chrono::system_clock::now().time_since_epoch()).count();

                        // Enforce wire-size constraint before commit
                        auto previewMsg = protocol::StructuredMessage::createMsgDirect(
                            registeredUsername, recipientInfo.username, msg.content, "msg-preview", nowSec);
                        previewMsg.attachment = verifiedAtt;
                        if (previewMsg.serializeWire().size() > protocol::MAX_MESSAGE_SIZE) {
                            m_logger.warning("Direct message from " + registeredUsername + " to " + recipientInfo.username +
                                             " rejected: exceeds wire limit (" + std::to_string(previewMsg.serializeWire().size()) + " bytes)");
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MESSAGE_TOO_LARGE, "Direct message envelope exceeds wire limit", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        // Persist to SQLite BEFORE delivering to recipient socket or returning ACK
                        std::string msgId;
                        std::string storeErr;
                        if (!m_messageStore.storeDirectMessage(registeredUsername, registeredUserId,
                                                               recipientInfo.username, recipientInfo.userId,
                                                               msg.content, nowSec, msgId, storeErr, verifiedAtt.attachmentId)) {
                            m_logger.error("Failed to persist direct message from " + registeredUsername + " to " + recipientInfo.username + ": " + storeErr);
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_STORAGE_ERROR, "Failed to persist direct message", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        auto directMsg = protocol::StructuredMessage::createMsgDirect(
                            registeredUsername, recipientInfo.username, msg.content, msgId, nowSec);
                        directMsg.attachment = verifiedAtt;

                        // Deliver to every device of the recipient and to the sender's other
                        // devices. Each send is serialized on that connection's sendMutex.
                        std::vector<ClientInfo> deliveryTargets = m_clientManager.getClientsByUsername(recipientInfo.username);
                        for (const auto& own : m_clientManager.getClientsByUsername(registeredUsername)) {
                            if (own.socket != clientSocket) deliveryTargets.push_back(own);
                        }
                        const std::string directWire = directMsg.serializeWire();
                        for (const auto& target : deliveryTargets) {
                            if (target.protocolVersion != protocol::ProtocolVersion::STRUCTURED_V1) continue;
                            bool delivered = false;
                            if (target.sendMutex && target.isClosed) {
                                std::lock_guard<std::mutex> sLock(*target.sendMutex);
                                if (!target.isClosed->load()) {
                                    delivered = ClientManager::sendAll(target.socket, directWire, target.username, &m_logger);
                                    if (!delivered && !target.isClosed->exchange(true)) {
                                        netShutdownSocket(target.socket, NET_SHUTDOWN_RDWR);
                                        netCloseSocket(target.socket);
                                    }
                                }
                            }
                            if (!delivered) {
                                // The message is already committed; a dead connection does not erase it.
                                m_clientManager.removeClient(target.socket);
                            }
                        }

                        // Send msg_direct_ack to sender
                        auto ack = protocol::StructuredMessage::createMsgDirectAck(msgId, recipientInfo.username, nowSec, msg.id);
                        ack.attachment = verifiedAtt;
                        ClientManager::sendAll(clientSocket, ack.serializeWire(), registeredUsername, &m_logger);

                        m_logger.info("Direct message committed and ACKed from " + registeredUsername + " to " + recipientInfo.username + " (msg_id: " + msgId + ")");
                    }
                    else if (msg.type == protocol::TYPE_ROOM_CREATE_REQ) {
                        std::string valErr;
                        if (!msg.validate(valErr)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, valErr, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        RoomMember member;
                        member.socket = clientSocket;
                        member.username = registeredUsername;
                        member.sendMutex = myClientInfo.sendMutex;
                        member.isClosed = myClientInfo.isClosed;
                        member.protocolVersion = clientProto;

                        int64_t nowSec = std::chrono::duration_cast<std::chrono::seconds>(
                            std::chrono::system_clock::now().time_since_epoch()).count();

                        std::string errCode, errMsg;
                        if (!m_roomManager.createRoom(msg.room, registeredUsername, member, nowSec, errCode, errMsg)) {
                            auto errResp = protocol::StructuredMessage::createError(errCode, errMsg, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        m_logger.info("Room created: " + msg.room + " by " + registeredUsername);
                        auto resp = protocol::StructuredMessage::createRoomCreateResp(msg.room, protocol::STATUS_OK, msg.id);
                        ClientManager::sendAll(clientSocket, resp.serializeWire(), registeredUsername, &m_logger);
                    }
                    else if (msg.type == protocol::TYPE_ROOM_JOIN_REQ) {
                        std::string valErr;
                        if (!msg.validate(valErr)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, valErr, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        RoomMember member;
                        member.socket = clientSocket;
                        member.username = registeredUsername;
                        member.sendMutex = myClientInfo.sendMutex;
                        member.isClosed = myClientInfo.isClosed;
                        member.protocolVersion = clientProto;

                        std::vector<RoomMember> peerTargets;
                        std::string canonRoom;
                        std::string errCode, errMsg;
                        if (!m_roomManager.joinRoom(msg.room, member, peerTargets, canonRoom, errCode, errMsg)) {
                            auto errResp = protocol::StructuredMessage::createError(errCode, errMsg, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        m_logger.info("User " + registeredUsername + " joined room " + canonRoom);

                        // Send join response to joining client
                        auto resp = protocol::StructuredMessage::createRoomJoinResp(canonRoom, protocol::STATUS_OK, msg.id);
                        ClientManager::sendAll(clientSocket, resp.serializeWire(), registeredUsername, &m_logger);

                        // Broadcast room_user_joined to existing room members
                        int64_t nowSec = std::chrono::duration_cast<std::chrono::seconds>(
                            std::chrono::system_clock::now().time_since_epoch()).count();
                        auto joinEvent = protocol::StructuredMessage::createRoomUserJoined(canonRoom, registeredUsername, nowSec);
                        std::string joinWire = joinEvent.serializeWire();

                        for (const auto& peer : peerTargets) {
                            if (peer.sendMutex && peer.isClosed) {
                                std::lock_guard<std::mutex> sLock(*peer.sendMutex);
                                if (!peer.isClosed->load()) {
                                    ClientManager::sendAll(peer.socket, joinWire, peer.username, &m_logger);
                                }
                            }
                        }
                    }
                    else if (msg.type == protocol::TYPE_ROOM_LEAVE_REQ) {
                        std::string valErr;
                        if (!msg.validate(valErr)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, valErr, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        std::vector<RoomMember> remainingTargets;
                        std::string canonRoom;
                        std::string errCode, errMsg;
                        if (!m_roomManager.leaveRoom(msg.room, clientSocket, remainingTargets, canonRoom, errCode, errMsg)) {
                            auto errResp = protocol::StructuredMessage::createError(errCode, errMsg, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        m_logger.info("User " + registeredUsername + " left room " + canonRoom);

                        // Send leave response to leaving client
                        auto resp = protocol::StructuredMessage::createRoomLeaveResp(canonRoom, protocol::STATUS_OK, msg.id);
                        ClientManager::sendAll(clientSocket, resp.serializeWire(), registeredUsername, &m_logger);

                        // Broadcast room_user_left to remaining members
                        int64_t nowSec = std::chrono::duration_cast<std::chrono::seconds>(
                            std::chrono::system_clock::now().time_since_epoch()).count();
                        auto leaveEvent = protocol::StructuredMessage::createRoomUserLeft(canonRoom, registeredUsername, nowSec);
                        std::string leaveWire = leaveEvent.serializeWire();

                        for (const auto& rem : remainingTargets) {
                            if (rem.sendMutex && rem.isClosed) {
                                std::lock_guard<std::mutex> sLock(*rem.sendMutex);
                                if (!rem.isClosed->load()) {
                                    ClientManager::sendAll(rem.socket, leaveWire, rem.username, &m_logger);
                                }
                            }
                        }
                    }
                    else if (msg.type == protocol::TYPE_ROOM_MSG_REQ) {
                        std::string valErr;
                        if (!msg.validate(valErr)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, valErr, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        std::vector<RoomMember> peerTargets;
                        std::string canonRoom;
                        int64_t roomInstanceId = 0;
                        std::string errCode, errMsg;
                        if (!m_roomManager.getRoomPeers(msg.room, clientSocket, peerTargets, canonRoom, roomInstanceId, errCode, errMsg)) {
                            auto errResp = protocol::StructuredMessage::createError(errCode, errMsg, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        protocol::AttachmentMetadata verifiedAtt;
                        if (msg.attachment.hasId()) {
                            int64_t upId = 0, tgtId = 0;
                            std::string attErr;
                            if (!m_messageStore.getAttachment(msg.attachment.attachmentId, verifiedAtt, upId, tgtId, attErr) ||
                                upId != registeredUserId) {
                                auto errResp = protocol::StructuredMessage::createError(
                                    protocol::ERR_INVALID_ATTACHMENT, "Attachment not found or not owned by sender", msg.id);
                                ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                                continue;
                            }
                            verifiedAtt.storagePath.clear();
                        }

                        int64_t nowSec = std::chrono::duration_cast<std::chrono::seconds>(
                            std::chrono::system_clock::now().time_since_epoch()).count();

                        // Enforce wire-size constraint before commit
                        auto previewMsg = protocol::StructuredMessage::createRoomMsg(
                            registeredUsername, canonRoom, msg.content, "msg-preview", nowSec);
                        previewMsg.attachment = verifiedAtt;
                        if (previewMsg.serializeWire().size() > protocol::MAX_MESSAGE_SIZE) {
                            m_logger.warning("Room message from " + registeredUsername + " to " + canonRoom + " exceeds wire limit (" +
                                             std::to_string(previewMsg.serializeWire().size()) + " > " + std::to_string(protocol::MAX_MESSAGE_SIZE) + ")");
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MESSAGE_TOO_LARGE, "Room message envelope exceeds wire limit", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        // Persist to SQLite BEFORE sending ACK or broadcasting
                        std::string msgId;
                        std::string storeErr;
                        if (!m_messageStore.storeRoomMessage(registeredUsername, registeredUserId,
                                                             canonRoom, roomInstanceId, msg.content, nowSec, msgId, storeErr, verifiedAtt.attachmentId)) {
                            m_logger.error("Failed to persist room message from " + registeredUsername + " to " + canonRoom + ": " + storeErr);
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_STORAGE_ERROR, "Failed to persist room message", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        auto roomMsg = protocol::StructuredMessage::createRoomMsg(
                            registeredUsername, canonRoom, msg.content, msgId, nowSec);
                        roomMsg.attachment = verifiedAtt;

                        // Send room_msg_ack to sender
                        auto ack = protocol::StructuredMessage::createRoomMsgAck(msgId, canonRoom, nowSec, msg.id);
                        ack.attachment = verifiedAtt;
                        ClientManager::sendAll(clientSocket, ack.serializeWire(), registeredUsername, &m_logger);

                        // Broadcast room message to room peers
                        std::string roomWire = roomMsg.serializeWire();
                        for (const auto& peer : peerTargets) {
                            if (peer.sendMutex && peer.isClosed) {
                                std::lock_guard<std::mutex> sLock(*peer.sendMutex);
                                if (!peer.isClosed->load()) {
                                    ClientManager::sendAll(peer.socket, roomWire, peer.username, &m_logger);
                                }
                            }
                        }

                        // Room message bodies are private application data and are not logged.
                    }
                    else if (msg.type == protocol::TYPE_ROOM_LIST_REQ) {
                        std::string valErr;
                        if (!msg.validate(valErr)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, valErr, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        auto activeRooms = m_roomManager.getRoomNames();
                        int page = (msg.page > 0) ? msg.page : 1;
                        int limit = (msg.limit > 0) ? msg.limit : protocol::DEFAULT_ROOM_LIST_LIMIT;
                        if (limit > protocol::MAX_ROOM_LIST_LIMIT) {
                            limit = protocol::MAX_ROOM_LIST_LIMIT;
                        }

                        int totalRooms = static_cast<int>(activeRooms.size());
                        int totalPages = (totalRooms + limit - 1) / limit;
                        if (totalPages < 1) totalPages = 1;

                        std::vector<std::string> pageRooms;
                        int startIndex = (page - 1) * limit;
                        if (startIndex < totalRooms) {
                            int endIndex = std::min(startIndex + limit, totalRooms);
                            for (int i = startIndex; i < endIndex; ++i) {
                                pageRooms.push_back(activeRooms[i]);
                            }
                        }

                        auto resp = protocol::StructuredMessage::createRoomListResp(pageRooms, totalRooms, page, totalPages, msg.id);
                        if (resp.serializeWire().size() > protocol::MAX_MESSAGE_SIZE) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MESSAGE_TOO_LARGE, "Room list response exceeds wire limit", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        ClientManager::sendAll(clientSocket, resp.serializeWire(), registeredUsername, &m_logger);
                    }
                    else if (msg.type == protocol::TYPE_ROOM_MEMBERS_REQ) {
                        std::string valErr;
                        if (!msg.validate(valErr)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, valErr, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        std::vector<std::string> allMembers;
                        std::string canonRoom;
                        int64_t roomInstanceId = 0;
                        std::string errCode, errMsg;
                        if (!m_roomManager.getRoomMemberNames(msg.room, clientSocket, allMembers, canonRoom, roomInstanceId, errCode, errMsg)) {
                            auto errResp = protocol::StructuredMessage::createError(errCode, errMsg, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        int page = (msg.page > 0) ? msg.page : 1;
                        int limit = (msg.limit > 0) ? msg.limit : protocol::DEFAULT_ROOM_MEMBERS_LIMIT;
                        if (limit > protocol::MAX_ROOM_MEMBERS_LIMIT) {
                            limit = protocol::MAX_ROOM_MEMBERS_LIMIT;
                        }

                        int totalMembers = static_cast<int>(allMembers.size());
                        int totalPages = (totalMembers + limit - 1) / limit;
                        if (totalPages < 1) totalPages = 1;

                        std::vector<std::string> pageMembers;
                        int startIndex = (page - 1) * limit;
                        if (startIndex < totalMembers) {
                            int endIndex = std::min(startIndex + limit, totalMembers);
                            for (int i = startIndex; i < endIndex; ++i) {
                                pageMembers.push_back(allMembers[i]);
                            }
                        }

                        auto resp = protocol::StructuredMessage::createRoomMembersResp(
                            canonRoom, pageMembers, totalMembers, page, totalPages, roomInstanceId, msg.id);
                        if (resp.serializeWire().size() > protocol::MAX_MESSAGE_SIZE) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MESSAGE_TOO_LARGE, "Room members response exceeds wire limit", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        ClientManager::sendAll(clientSocket, resp.serializeWire(), registeredUsername, &m_logger);
                    }
                    else if (msg.type == protocol::TYPE_HISTORY_REQ) {
                        std::string valErr;
                        if (!msg.validate(valErr)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, valErr, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        int limit = (msg.limit > 0) ? msg.limit : protocol::DEFAULT_HISTORY_LIMIT;
                        if (limit > protocol::MAX_HISTORY_LIMIT) {
                            limit = protocol::MAX_HISTORY_LIMIT;
                        }

                        std::vector<protocol::HistoryItem> retrievedItems;
                        bool hasMore = false;
                        std::string storeErr;
                        std::string respCanonRoom = msg.room;

                        if (msg.conversationType == protocol::CONV_PUBLIC) {
                            if (!m_messageStore.getPublicHistory(limit, msg.beforeId, msg.afterId, retrievedItems, hasMore, storeErr)) {
                                m_logger.error("Failed to query public history for " + registeredUsername + ": " + storeErr);
                                auto errResp = protocol::StructuredMessage::createError(
                                    protocol::ERR_STORAGE_ERROR, "Storage failure while retrieving history", msg.id);
                                ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                                continue;
                            }
                        }
                        else if (msg.conversationType == protocol::CONV_DIRECT) {
                            if (protocol::equalsIgnoreCase(registeredUsername, msg.withUser)) {
                                auto errResp = protocol::StructuredMessage::createError(
                                    protocol::ERR_CANNOT_MESSAGE_SELF, "Cannot query conversation history with yourself", msg.id);
                                ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                                continue;
                            }

                            int64_t peerUserId = 0;
                            std::string canonicalPeer;
                            if (!m_messageStore.findAccount(msg.withUser, peerUserId, canonicalPeer, storeErr)) {
                                auto errResp = protocol::StructuredMessage::createError(
                                    protocol::ERR_INVALID_CONVERSATION, "That conversation is unavailable", msg.id);
                                ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                                continue;
                            }
                            if (!m_messageStore.getDirectHistory(registeredUserId, peerUserId, limit, msg.beforeId, msg.afterId, retrievedItems, hasMore, storeErr)) {
                                m_logger.error("Failed to query direct history between " + registeredUsername + " and " + msg.withUser + ": " + storeErr);
                                auto errResp = protocol::StructuredMessage::createError(
                                    protocol::ERR_STORAGE_ERROR, "Storage failure while retrieving history", msg.id);
                                ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                                continue;
                            }
                        }
                        else if (msg.conversationType == protocol::CONV_ROOM) {
                            int64_t roomInstanceId = 0;
                            std::string errCode, errMsg;
                            if (!m_roomManager.getRoomInstanceId(msg.room, clientSocket, roomInstanceId, respCanonRoom, errCode, errMsg)) {
                                auto errResp = protocol::StructuredMessage::createError(errCode, errMsg, msg.id);
                                ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                                continue;
                            }

                            if (!m_messageStore.getRoomHistory(roomInstanceId, limit, msg.beforeId, msg.afterId, retrievedItems, hasMore, storeErr)) {
                                m_logger.error("Failed to query room history for " + respCanonRoom + ": " + storeErr);
                                auto errResp = protocol::StructuredMessage::createError(
                                    protocol::ERR_STORAGE_ERROR, "Storage failure while retrieving history", msg.id);
                                ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                                continue;
                            }
                        }
                        else {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_INVALID_CONVERSATION, "Invalid conversation type: " + msg.conversationType, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        // Pack messages into history_resp enforcing the MAX_MESSAGE_SIZE wire limit.
                        auto resp = protocol::StructuredMessage::createHistoryResp(
                            msg.conversationType, msg.withUser, respCanonRoom, {}, hasMore, msg.id);

                        std::vector<protocol::HistoryItem> packed;
                        if (!msg.afterId.empty()) {
                            // Forward pagination: pack from oldest to newest (closest to after_id)
                            for (size_t i = 0; i < retrievedItems.size(); ++i) {
                                packed.push_back(retrievedItems[i]);
                                resp.historyItems = packed;
                                resp.count = static_cast<int>(packed.size());
                                if (resp.serializeWire().size() > protocol::MAX_MESSAGE_SIZE) {
                                    packed.pop_back();
                                    resp.historyItems = packed;
                                    resp.count = static_cast<int>(packed.size());
                                    resp.hasMore = true;
                                    break;
                                }
                            }
                        } else {
                            // Default latest or backward pagination: pack from newest to oldest (closest to latest/cursor)
                            for (int i = static_cast<int>(retrievedItems.size()) - 1; i >= 0; --i) {
                                packed.push_back(retrievedItems[i]);
                                resp.historyItems = packed;
                                resp.count = static_cast<int>(packed.size());
                                if (resp.serializeWire().size() > protocol::MAX_MESSAGE_SIZE) {
                                    packed.pop_back();
                                    resp.historyItems = packed;
                                    resp.count = static_cast<int>(packed.size());
                                    resp.hasMore = true;
                                    break;
                                }
                            }
                            // Restore chronological ASC order
                            std::reverse(packed.begin(), packed.end());
                            resp.historyItems = packed;
                            resp.count = static_cast<int>(packed.size());
                        }

                        if (packed.empty() && !retrievedItems.empty()) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MESSAGE_TOO_LARGE,
                                "Historical message exceeds the wire framing limit for history response",
                                msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        ClientManager::sendAll(clientSocket, resp.serializeWire(), registeredUsername, &m_logger);
                    }
                    else if (msg.type == protocol::TYPE_ATTACHMENT_REGISTER_REQ) {
                        std::string valErr;
                        if (!msg.validate(valErr)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, valErr, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }
                        std::string storeErr;
                        if (!m_messageStore.registerAttachment(msg.attachment, registeredUserId, registeredUsername, storeErr)) {
                            m_logger.error("Failed to register attachment for " + registeredUsername + ": " + storeErr);
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_STORAGE_ERROR, "Failed to register attachment metadata", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }
                        protocol::StructuredMessage resp;
                        resp.type = std::string(protocol::TYPE_ATTACHMENT_REGISTER_RESP);
                        resp.status = std::string(protocol::STATUS_OK);
                        resp.id = msg.id;
                        resp.attachment = msg.attachment;
                        resp.attachment.storagePath.clear();
                        ClientManager::sendAll(clientSocket, resp.serializeWire(), registeredUsername, &m_logger);
                    }
                    else if (msg.type == protocol::TYPE_ATTACHMENT_GET_REQ) {
                        std::string valErr;
                        if (!msg.validate(valErr)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_MALFORMED_MESSAGE, valErr, msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }
                        protocol::AttachmentMetadata att;
                        int64_t uploaderId = 0;
                        int64_t targetId = 0;
                        std::string storeErr;
                        if (!m_messageStore.getAttachment(msg.attachment.attachmentId, att, uploaderId, targetId, storeErr)) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_ATTACHMENT_NOT_FOUND, "Attachment not found", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        bool authorized = (uploaderId == registeredUserId);
                        if (!authorized) {
                            if (att.convType == protocol::CONV_PUBLIC) {
                                authorized = true;
                            } else if (att.convType == protocol::CONV_DIRECT) {
                                authorized = (targetId > 0 && targetId == registeredUserId) ||
                                             (!att.targetUser.empty() && protocol::equalsIgnoreCase(att.targetUser, registeredUsername));
                            } else if (att.convType == protocol::CONV_ROOM && !att.roomName.empty()) {
                                int64_t roomInstId = 0;
                                std::string canonRoom, errCode, errMsg;
                                authorized = m_roomManager.getRoomInstanceId(att.roomName, clientSocket, roomInstId, canonRoom, errCode, errMsg);
                            }
                        }

                        if (!authorized) {
                            auto errResp = protocol::StructuredMessage::createError(
                                protocol::ERR_UNAUTHORIZED, "You are not authorized to access this attachment", msg.id);
                            ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                            continue;
                        }

                        protocol::StructuredMessage resp;
                        resp.type = std::string(protocol::TYPE_ATTACHMENT_GET_RESP);
                        resp.status = std::string(protocol::STATUS_OK);
                        resp.id = msg.id;
                        resp.attachment = att;
                        ClientManager::sendAll(clientSocket, resp.serializeWire(), registeredUsername, &m_logger);
                    }
                    else {
                        m_logger.warning("Unknown message type '" + msg.type + "' from " + registeredUsername);
                        auto errResp = protocol::StructuredMessage::createError(
                            protocol::ERR_UNKNOWN_TYPE, "Unknown message type: " + msg.type, msg.id);
                        ClientManager::sendAll(clientSocket, errResp.serializeWire(), registeredUsername, &m_logger);
                        continue;
                    }
                }
                else {
                    // Legacy Protocol (v0) message handling
                    if (line == protocol::CMD_QUIT) {
                        userRequestedQuit = true;
                        shouldExit = true;
                        break;
                    }

                    // Suppress empty chat lines
                    if (line.empty()) {
                        continue;
                    }

                    int64_t nowSec = std::chrono::duration_cast<std::chrono::seconds>(
                        std::chrono::system_clock::now().time_since_epoch()).count();

                    std::string msgId;
                    std::string storeErr;
                    if (!m_messageStore.storePublicMessage(registeredUsername, registeredUserId, line, nowSec, msgId, storeErr)) {
                        m_logger.error("Failed to persist legacy message from " + registeredUsername + ": " + storeErr);
                        continue;
                    }

                    // Broadcast chat message to all other connected clients
                    std::string legacyBroadcast = "[" + registeredUsername + "]: " + line;
                    auto structBroadcast = protocol::StructuredMessage::createMsgBroadcast(
                        registeredUsername, line, msgId, nowSec);
                    m_clientManager.broadcastStructured(structBroadcast, legacyBroadcast, clientSocket);
                }
            }

            if (shouldExit) {
                break;
            }

            // Bound per-client receive buffer to prevent memory exhaustion without delimiter
            if (receiveBuffer.size() > protocol::MAX_MESSAGE_SIZE) {
                m_logger.warning("Client exceeded MAX_MESSAGE_SIZE without delimiter (" + std::to_string(receiveBuffer.size()) + " bytes) from " + (isRegistered ? registeredUsername : clientEndpoint) + ". Terminating connection.");
                break;
            }
        }
        else if (bytesReceived == 0) {
            // Client closed connection gracefully
            break;
        }
        else {
            int err = netGetLastError();
            if (m_isRunning && !netIsInterrupted(err) && !netIsBadSocket(err) && !netIsConnAbortedOrReset(err)) {
                m_logger.error("recv() failed for " + (isRegistered ? registeredUsername : clientEndpoint)
                               + " with error code: " + std::to_string(err));
            }
            break;
        }
    }

    // Unregister client from ClientManager and RoomManager before broadcasting leave notification
    if (isRegistered) {
        std::string departingUser = registeredUsername;
        bool removed = m_clientManager.removeClient(clientSocket);
        isRegistered = false;

        // Clean up client from all chat rooms and broadcast room_user_left to remaining members
        std::vector<RoomLeaveEvent> roomEvents;
        m_roomManager.removeClientFromAllRooms(clientSocket, roomEvents);

        int64_t nowSec = std::chrono::duration_cast<std::chrono::seconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();

        for (const auto& rEvent : roomEvents) {
            auto roomLeftMsg = protocol::StructuredMessage::createRoomUserLeft(
                rEvent.roomName, departingUser, nowSec);
            std::string roomLeftWire = roomLeftMsg.serializeWire();
            for (const auto& remMember : rEvent.remainingMembers) {
                if (remMember.sendMutex && remMember.isClosed) {
                    std::lock_guard<std::mutex> sLock(*remMember.sendMutex);
                    if (!remMember.isClosed->load()) {
                        ClientManager::sendAll(remMember.socket, roomLeftWire, remMember.username, &m_logger);
                    }
                }
            }
        }

        if (removed) {
            if (userRequestedQuit) {
                m_logger.info("User left: " + departingUser + " (requested disconnect)");
            } else {
                m_logger.info("User disconnected: " + departingUser);
            }

            // Broadcast leave notification to all remaining connected clients
            std::string legacyLeave = std::string(protocol::PREFIX_SYSTEM) + " " + departingUser + " has left the chat.";
            auto structLeave = protocol::StructuredMessage::createSystemEvent(
                protocol::EVENT_LEAVE, departingUser, legacyLeave, nowSec);
            // Presence is per account: stay online while another device is connected.
            if (m_clientManager.countClientsByUsername(departingUser) == 0) {
                m_clientManager.broadcastStructured(structLeave, legacyLeave, clientSocket);
            }
        }
    }

    // Safely close this worker's client socket exactly once
    if (isClosed && !isClosed->exchange(true)) {
        netShutdownSocket(clientSocket, NET_SHUTDOWN_RDWR);
        netCloseSocket(clientSocket);
    }
}

bool Server::initializeSocket() {
    if (!netInit()) {
        int err = netGetLastError();
        m_logger.error("Network initialization failed with error code: " + std::to_string(err));
        return false;
    }
    m_netInitialized = true;
#if defined(_WIN32)
    m_logger.info("Winsock initialized.");
#else
    m_logger.info("POSIX networking initialized (SIGPIPE ignored).");
#endif

    // Create IPv4 TCP stream socket
    m_serverSocket = socket(AF_INET, SOCK_STREAM, 0);
    if (m_serverSocket == INVALID_SOCKET) {
        m_logger.error("socket() creation failed with error code: " + std::to_string(netGetLastError()));
        return false;
    }

    // Set SO_REUSEADDR to enable immediate reuse of the local address/port upon restart
    int opt = 1;
    if (setsockopt(m_serverSocket, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&opt), sizeof(opt)) == SOCKET_ERROR) {
        m_logger.warning("setsockopt(SO_REUSEADDR) failed with error code: " + std::to_string(netGetLastError()));
    }

    // Keep the C++ backend private to this machine. Browser clients reach it through
    // the TLS-protected WSS bridge; the bridge-to-server TCP hop stays on loopback.
    std::memset(&m_serverAddr, 0, sizeof(m_serverAddr));
    m_serverAddr.sin_family = AF_INET;
    m_serverAddr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    m_serverAddr.sin_port = htons(static_cast<uint16_t>(m_port));

    return true;
}

bool Server::bindSocket() {
    // Bind the backend only on loopback; never expose credential-bearing TCP to the LAN.
    int result = bind(m_serverSocket, reinterpret_cast<SOCKADDR*>(&m_serverAddr), sizeof(m_serverAddr));
    if (result == SOCKET_ERROR) {
        int err = netGetLastError();
        m_logger.error("bind() failed on port " + std::to_string(m_port) + " with error code: " + std::to_string(err));

        if (netIsAddrInUse(err)) {
            m_logger.error("Diagnosis: Port " + std::to_string(m_port) + " is already in use by another application.");
        } else if (netIsAccessDenied(err)) {
            m_logger.error("Diagnosis: Access denied. Insufficient permissions to bind to port " + std::to_string(m_port) + ".");
        } else if (netIsBadSocket(err)) {
            m_logger.error("Diagnosis: Invalid socket descriptor specified.");
        } else {
            m_logger.error("Diagnosis: Check socket state or network configuration.");
        }
        return false;
    }
    return true;
}

bool Server::startListening() {
    // Put socket into listening mode with a connection backlog of 5
    constexpr int BACKLOG = 5;
    int result = listen(m_serverSocket, BACKLOG);
    if (result == SOCKET_ERROR) {
        m_logger.error("listen() failed with error code: " + std::to_string(netGetLastError()));
        return false;
    }
    return true;
}

void Server::closeSocket(SOCKET& s) {
    if (s != INVALID_SOCKET) {
        netShutdownSocket(s, NET_SHUTDOWN_RDWR);
        netCloseSocket(s);
        s = INVALID_SOCKET;
    }
}

void Server::cleanup() {
    stop();
}

void Server::stop() {
    if (!m_isRunning.exchange(false)) {
        return;
    }

    m_logger.info("Server shutting down.");

    // 1. Close listening socket so accept() unblocks
    closeSocket(m_serverSocket);

    // 2. Close active client connections so blocking recv() unblocks
    m_clientManager.closeAllClients();

    {
        std::lock_guard<std::mutex> lock(m_threadsMutex);
        for (auto& worker : m_workers) {
            if (worker.isClosed && !worker.isClosed->exchange(true)) {
                netShutdownSocket(worker.socket, NET_SHUTDOWN_RDWR);
                netCloseSocket(worker.socket);
            }
        }
    }

    // 3. Join all tracked worker threads
    {
        std::lock_guard<std::mutex> lock(m_threadsMutex);
        for (auto& worker : m_workers) {
            if (worker.th.joinable()) {
                worker.th.join();
            }
        }
        m_workers.clear();
    }

    // 4. Clean up network subsystem
    if (m_netInitialized.exchange(false)) {
        netCleanup();
    }

    // 5. Close message store
    m_messageStore.close();

    m_logger.info("Server stopped.");
}

bool Server::isRunning() const {
    return m_isRunning;
}

int Server::getPort() const {
    return m_port;
}
