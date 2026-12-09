// message_store.h - Declaration of MessageStore for SQLite-backed chat persistence.
// Provides thread-safe, RAII-managed storage and retrieval for public, direct, and room messages.

#pragma once
#ifndef MESSAGE_STORE_H
#define MESSAGE_STORE_H

#include <string>
#include <vector>
#include <mutex>
#include <atomic>
#include <cstdint>
#include <string_view>

#include "protocol_message.h"

struct sqlite3;
struct sqlite3_stmt;

enum class AccountResult {
    SUCCESS,
    USERNAME_TAKEN,
    INVALID_USERNAME,
    INVALID_PASSWORD,
    INVALID_CREDENTIALS,
    STORAGE_ERROR
};

class MessageStore {
public:
    explicit MessageStore(std::string dbPath = "chat_history.db");
    ~MessageStore();

    MessageStore(const MessageStore&) = delete;
    MessageStore& operator=(const MessageStore&) = delete;

    // Initializes database connection, executes schema setup, queries high-water marks,
    // and prepares SQL statements. Returns false and sets outErr on failure.
    bool init(std::string& outErr);

    // Closes database handle and finalizes statements
    void close();

    // High-water mark accessors to synchronize sequence generators on server restart
    int64_t getLastId() const;
    int64_t getLastRoomInstanceId() const;

    AccountResult createAccount(const std::string& username,
                                const std::string& password,
                                int64_t& outUserId,
                                std::string& outUsername,
                                std::string& outErr);
    AccountResult authenticate(const std::string& username,
                               const std::string& password,
                               int64_t& outUserId,
                               std::string& outUsername,
                               std::string& outErr);
    bool findAccount(const std::string& username, int64_t& outUserId, std::string& outUsername, std::string& outErr) const;

    // Attachment metadata operations
    bool registerAttachment(const protocol::AttachmentMetadata& att,
                            int64_t uploaderUserId,
                            const std::string& uploaderUsername,
                            std::string& outErr);

    bool getAttachment(const std::string& attachmentId,
                       protocol::AttachmentMetadata& outAtt,
                       int64_t& outUploaderUserId,
                       int64_t& outTargetUserId,
                       std::string& outErr) const;

    // Message storage operations (returns true on success, false on failure)
    bool storePublicMessage(const std::string& sender,
                            int64_t senderUserId,
                            const std::string& content,
                            int64_t timestamp,
                            std::string& outMsgId,
                            std::string& outErr,
                            const std::string& attachmentId = "");

    bool storeDirectMessage(const std::string& sender,
                            int64_t senderUserId,
                            const std::string& recipient,
                            int64_t recipientUserId,
                            const std::string& content,
                            int64_t timestamp,
                            std::string& outMsgId,
                            std::string& outErr,
                            const std::string& attachmentId = "");

    bool storeRoomMessage(const std::string& sender,
                          int64_t senderUserId,
                          const std::string& roomName,
                          int64_t roomInstanceId,
                          const std::string& content,
                          int64_t timestamp,
                          std::string& outMsgId,
                          std::string& outErr,
                          const std::string& attachmentId = "");

    // History retrieval operations with deterministic cursor pagination and chronological ordering
    bool getPublicHistory(int limit,
                          std::string_view beforeId,
                          std::string_view afterId,
                          std::vector<protocol::HistoryItem>& outItems,
                          bool& outHasMore,
                          std::string& outErr);

    bool getDirectHistory(int64_t user1Id,
                          int64_t user2Id,
                          int limit,
                          std::string_view beforeId,
                          std::string_view afterId,
                          std::vector<protocol::HistoryItem>& outItems,
                          bool& outHasMore,
                          std::string& outErr);

    bool getRoomHistory(int64_t roomInstanceId,
                        int limit,
                        std::string_view beforeId,
                        std::string_view afterId,
                        std::vector<protocol::HistoryItem>& outItems,
                        bool& outHasMore,
                        std::string& outErr);

    // Diagnostic / testing hook to simulate write failures
    void setSimulateFailure(bool sim) { m_simulateFailure.store(sim); }

    // Static helper to normalize conversation pairs (e.g. "alice:bob")
    static std::string makeDirectPair(std::string_view u1, std::string_view u2);

    // Static helper to parse numeric message IDs from "msg-<id>" or "<id>"
    static int64_t parseCursorId(std::string_view cursorStr);

private:
    std::string m_dbPath;
    sqlite3* m_db{nullptr};
    mutable std::mutex m_mutex;

    int64_t m_lastId{0};
    int64_t m_lastRoomInstanceId{0};
    std::atomic<bool> m_simulateFailure{false};

    sqlite3_stmt* m_stmtInsert{nullptr};

    void finalizeStatements();
    bool executeSchema(std::string& outErr);
    bool prepareStatements(std::string& outErr);
    bool addColumnIfMissing(const char* table, const char* column, const char* definition, std::string& outErr);
};

#endif // MESSAGE_STORE_H
