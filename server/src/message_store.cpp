// message_store.cpp - Implementation of MessageStore for SQLite-backed chat persistence.

#include "message_store.h"

#include <sqlite3.h>
#include <cstdlib>
#include <cctype>
#include <algorithm>
#include <sstream>
#include <array>
#include <mutex>
#include <argon2.h>
#include "secure_random.h"

MessageStore::MessageStore(std::string dbPath)
    : m_dbPath(std::move(dbPath)) {
}

MessageStore::~MessageStore() {
    close();
}

void MessageStore::finalizeStatements() {
    if (m_stmtInsert) {
        sqlite3_finalize(m_stmtInsert);
        m_stmtInsert = nullptr;
    }
}

void MessageStore::close() {
    std::lock_guard<std::mutex> lock(m_mutex);
    finalizeStatements();
    if (m_db) {
        sqlite3_close_v2(m_db);
        m_db = nullptr;
    }
}

int64_t MessageStore::getLastId() const {
    std::lock_guard<std::mutex> lock(m_mutex);
    return m_lastId;
}

int64_t MessageStore::getLastRoomInstanceId() const {
    std::lock_guard<std::mutex> lock(m_mutex);
    return m_lastRoomInstanceId;
}

std::string MessageStore::makeDirectPair(std::string_view u1, std::string_view u2) {
    std::string a, b;
    a.reserve(u1.size());
    for (char c : u1) a.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(c))));

    b.reserve(u2.size());
    for (char c : u2) b.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(c))));

    if (a < b) {
        return a + ":" + b;
    } else {
        return b + ":" + a;
    }
}

namespace {
constexpr uint32_t ARGON2_ITERATIONS = 2;
constexpr uint32_t ARGON2_MEMORY_KIB = 19 * 1024;
constexpr uint32_t ARGON2_PARALLELISM = 1;
constexpr size_t PASSWORD_MIN_BYTES = 8;
constexpr size_t PASSWORD_MAX_BYTES = 256;
std::mutex g_argonMutex;

std::string normalizeUsername(std::string_view username) {
    std::string normalized;
    normalized.reserve(username.size());
    for (unsigned char ch : username) {
        normalized.push_back(static_cast<char>(std::tolower(ch)));
    }
    return normalized;
}

const std::string& dummyPasswordHash() {
    static const std::string hash = [] {
        const std::array<unsigned char, 16> salt = {
            0x6d, 0x4f, 0x12, 0x93, 0x2a, 0x71, 0x88, 0x0c,
            0x17, 0xbb, 0x45, 0x69, 0x01, 0x2e, 0x9a, 0xd3};
        std::array<char, 256> encoded{};
        if (argon2id_hash_encoded(ARGON2_ITERATIONS, ARGON2_MEMORY_KIB, ARGON2_PARALLELISM,
                                  "chat-dummy", 10, salt.data(), salt.size(), 32,
                                  encoded.data(), encoded.size()) != ARGON2_OK) {
            return std::string{};
        }
        return std::string(encoded.data());
    }();
    return hash;
}
}

AccountResult MessageStore::createAccount(const std::string& username,
                                          const std::string& password,
                                          int64_t& outUserId,
                                          std::string& outUsername,
                                          std::string& outErr) {
    outUserId = 0;
    outUsername.clear();
    if (!protocol::isValidUsername(username)) {
        return AccountResult::INVALID_USERNAME;
    }
    if (password.size() < PASSWORD_MIN_BYTES || password.size() > PASSWORD_MAX_BYTES) {
        return AccountResult::INVALID_PASSWORD;
    }

    std::array<unsigned char, 16> salt{};
    if (!secureRandomBytes(salt.data(), salt.size())) {
        outErr = "Secure random salt generation failed";
        return AccountResult::STORAGE_ERROR;
    }
    std::array<char, 256> encoded{};
    int hashResult = ARGON2_OK;
    {
        std::lock_guard<std::mutex> hashLock(g_argonMutex);
        hashResult = argon2id_hash_encoded(
            ARGON2_ITERATIONS, ARGON2_MEMORY_KIB, ARGON2_PARALLELISM,
            password.data(), password.size(), salt.data(), salt.size(), 32,
            encoded.data(), encoded.size());
    }
    if (hashResult != ARGON2_OK) {
        outErr = "Password hashing failed";
        return AccountResult::STORAGE_ERROR;
    }

    const std::string normalized = normalizeUsername(username);
    std::lock_guard<std::mutex> lock(m_mutex);
    if (!m_db) {
        outErr = "Database not initialized";
        return AccountResult::STORAGE_ERROR;
    }

    sqlite3_stmt* stmt = nullptr;
    const char* sql = "INSERT INTO users (username, username_norm, password_hash, created_at) VALUES (?, ?, ?, CAST(strftime('%s','now') AS INTEGER));";
    if (sqlite3_prepare_v2(m_db, sql, -1, &stmt, nullptr) != SQLITE_OK) {
        outErr = sqlite3_errmsg(m_db);
        return AccountResult::STORAGE_ERROR;
    }
    sqlite3_bind_text(stmt, 1, username.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(stmt, 2, normalized.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(stmt, 3, encoded.data(), -1, SQLITE_TRANSIENT);
    const int rc = sqlite3_step(stmt);
    if (rc == SQLITE_DONE) {
        outUserId = sqlite3_last_insert_rowid(m_db);
        outUsername = username;
        sqlite3_finalize(stmt);
        return AccountResult::SUCCESS;
    }
    if (rc == SQLITE_CONSTRAINT || rc == SQLITE_CONSTRAINT_UNIQUE) {
        sqlite3_finalize(stmt);
        return AccountResult::USERNAME_TAKEN;
    }
    outErr = sqlite3_errmsg(m_db);
    sqlite3_finalize(stmt);
    return AccountResult::STORAGE_ERROR;
}

AccountResult MessageStore::authenticate(const std::string& username,
                                         const std::string& password,
                                         int64_t& outUserId,
                                         std::string& outUsername,
                                         std::string& outErr) {
    outUserId = 0;
    outUsername.clear();
    if (!protocol::isValidUsername(username) || password.empty() || password.size() > PASSWORD_MAX_BYTES) {
        return AccountResult::INVALID_CREDENTIALS;
    }

    int64_t foundId = 0;
    std::string foundUsername;
    std::string storedHash;
    {
        std::lock_guard<std::mutex> lock(m_mutex);
        if (!m_db) {
            outErr = "Database not initialized";
            return AccountResult::STORAGE_ERROR;
        }
        sqlite3_stmt* stmt = nullptr;
        const char* sql = "SELECT id, username, password_hash FROM users WHERE username_norm = ? LIMIT 1;";
        if (sqlite3_prepare_v2(m_db, sql, -1, &stmt, nullptr) != SQLITE_OK) {
            outErr = sqlite3_errmsg(m_db);
            return AccountResult::STORAGE_ERROR;
        }
        const std::string normalized = normalizeUsername(username);
        sqlite3_bind_text(stmt, 1, normalized.c_str(), -1, SQLITE_TRANSIENT);
        if (sqlite3_step(stmt) == SQLITE_ROW) {
            foundId = sqlite3_column_int64(stmt, 0);
            const auto* name = sqlite3_column_text(stmt, 1);
            const auto* hash = sqlite3_column_text(stmt, 2);
            if (name) foundUsername = reinterpret_cast<const char*>(name);
            if (hash) storedHash = reinterpret_cast<const char*>(hash);
        }
        sqlite3_finalize(stmt);
    }

    bool hashMatches = false;
    {
        std::lock_guard<std::mutex> hashLock(g_argonMutex);
        const std::string& candidateHash = storedHash.empty() ? dummyPasswordHash() : storedHash;
        hashMatches = !candidateHash.empty() &&
            argon2id_verify(candidateHash.c_str(), password.data(), password.size()) == ARGON2_OK;
    }
    if (foundId == 0 || !hashMatches) {
        return AccountResult::INVALID_CREDENTIALS;
    }
    outUserId = foundId;
    outUsername = std::move(foundUsername);
    return AccountResult::SUCCESS;
}

bool MessageStore::findAccount(const std::string& username, int64_t& outUserId, std::string& outUsername, std::string& outErr) const {
    outUserId = 0;
    outUsername.clear();
    if (!protocol::isValidUsername(username)) return false;
    std::lock_guard<std::mutex> lock(m_mutex);
    if (!m_db) {
        outErr = "Database not initialized";
        return false;
    }
    sqlite3_stmt* stmt = nullptr;
    const char* sql = "SELECT id, username FROM users WHERE username_norm = ? LIMIT 1;";
    if (sqlite3_prepare_v2(m_db, sql, -1, &stmt, nullptr) != SQLITE_OK) {
        outErr = sqlite3_errmsg(m_db);
        return false;
    }
    const std::string normalized = normalizeUsername(username);
    sqlite3_bind_text(stmt, 1, normalized.c_str(), -1, SQLITE_TRANSIENT);
    const int rc = sqlite3_step(stmt);
    if (rc == SQLITE_ROW) {
        outUserId = sqlite3_column_int64(stmt, 0);
        const auto* name = sqlite3_column_text(stmt, 1);
        if (name) outUsername = reinterpret_cast<const char*>(name);
    } else if (rc != SQLITE_DONE) {
        outErr = sqlite3_errmsg(m_db);
    }
    sqlite3_finalize(stmt);
    return outUserId > 0;
}

int64_t MessageStore::parseCursorId(std::string_view cursorStr) {
    if (cursorStr.empty()) {
        return 0;
    }
    if (cursorStr.rfind("msg-", 0) == 0) {
        cursorStr.remove_prefix(4);
    }
    try {
        return std::stoll(std::string(cursorStr));
    } catch (...) {
        return 0;
    }
}

bool MessageStore::executeSchema(std::string& outErr) {
    const char* ddl =
        "PRAGMA journal_mode=WAL;\n"
        "PRAGMA synchronous=NORMAL;\n"
        "PRAGMA foreign_keys=ON;\n"
        "CREATE TABLE IF NOT EXISTS users (\n"
        "    id INTEGER PRIMARY KEY AUTOINCREMENT,\n"
        "    username TEXT NOT NULL,\n"
        "    username_norm TEXT NOT NULL UNIQUE,\n"
        "    password_hash TEXT NOT NULL,\n"
        "    created_at INTEGER NOT NULL\n"
        ");\n"
        "CREATE TABLE IF NOT EXISTS messages (\n"
        "    id INTEGER PRIMARY KEY,\n"
        "    msg_id TEXT UNIQUE NOT NULL,\n"
        "    conv_type TEXT NOT NULL,\n"
        "    sender TEXT NOT NULL,\n"
        "    sender_user_id INTEGER REFERENCES users(id),\n"
        "    recipient TEXT,\n"
        "    recipient_user_id INTEGER REFERENCES users(id),\n"
        "    direct_pair TEXT,\n"
        "    room_name TEXT,\n"
        "    room_instance_id INTEGER,\n"
        "    content TEXT NOT NULL,\n"
        "    created_at INTEGER NOT NULL\n"
        ");\n"
        "CREATE INDEX IF NOT EXISTS idx_messages_public ON messages(conv_type, id ASC);\n"
        "CREATE INDEX IF NOT EXISTS idx_messages_direct ON messages(conv_type, direct_pair, id ASC);\n"
        "CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(conv_type, room_instance_id, id ASC);\n"
        "CREATE TABLE IF NOT EXISTS attachments (\n"
        "    id INTEGER PRIMARY KEY AUTOINCREMENT,\n"
        "    attachment_id TEXT UNIQUE NOT NULL,\n"
        "    uploader_user_id INTEGER NOT NULL REFERENCES users(id),\n"
        "    uploader_username TEXT NOT NULL,\n"
        "    original_filename TEXT NOT NULL,\n"
        "    mime_type TEXT NOT NULL,\n"
        "    category TEXT NOT NULL,\n"
        "    file_size INTEGER NOT NULL,\n"
        "    storage_path TEXT NOT NULL,\n"
        "    sha256 TEXT NOT NULL,\n"
        "    created_at INTEGER NOT NULL,\n"
        "    conv_type TEXT NOT NULL,\n"
        "    target_username TEXT,\n"
        "    target_user_id INTEGER REFERENCES users(id),\n"
        "    room_name TEXT,\n"
        "    msg_id TEXT\n"
        ");\n"
        "CREATE INDEX IF NOT EXISTS idx_attachments_msg ON attachments(msg_id);\n";

    char* errMsg = nullptr;
    int rc = sqlite3_exec(m_db, ddl, nullptr, nullptr, &errMsg);
    if (rc != SQLITE_OK) {
        outErr = (errMsg != nullptr) ? errMsg : "Failed to execute schema DDL";
        if (errMsg) sqlite3_free(errMsg);
        return false;
    }
    if (!addColumnIfMissing("messages", "sender_user_id", "INTEGER REFERENCES users(id)", outErr) ||
        !addColumnIfMissing("messages", "recipient_user_id", "INTEGER REFERENCES users(id)", outErr) ||
        !addColumnIfMissing("messages", "attachment_id", "TEXT", outErr)) {
        return false;
    }
    const char* userIndexSql = "CREATE INDEX IF NOT EXISTS idx_messages_direct_users ON messages(conv_type, sender_user_id, recipient_user_id, id ASC);";
    if (sqlite3_exec(m_db, userIndexSql, nullptr, nullptr, &errMsg) != SQLITE_OK) {
        outErr = errMsg ? errMsg : "Failed to create message identity index";
        if (errMsg) sqlite3_free(errMsg);
        return false;
    }
    return true;
}

bool MessageStore::addColumnIfMissing(const char* table, const char* column, const char* definition, std::string& outErr) {
    std::string pragma = "PRAGMA table_info(" + std::string(table) + ");";
    sqlite3_stmt* stmt = nullptr;
    if (sqlite3_prepare_v2(m_db, pragma.c_str(), -1, &stmt, nullptr) != SQLITE_OK) {
        outErr = sqlite3_errmsg(m_db);
        return false;
    }
    bool exists = false;
    while (sqlite3_step(stmt) == SQLITE_ROW) {
        const auto* name = sqlite3_column_text(stmt, 1);
        if (name && std::string_view(reinterpret_cast<const char*>(name)) == column) {
            exists = true;
            break;
        }
    }
    sqlite3_finalize(stmt);
    if (exists) return true;
    const std::string alter = "ALTER TABLE " + std::string(table) + " ADD COLUMN " + column + " " + definition + ";";
    char* errMsg = nullptr;
    if (sqlite3_exec(m_db, alter.c_str(), nullptr, nullptr, &errMsg) != SQLITE_OK) {
        outErr = errMsg ? errMsg : "Failed to add identity column";
        if (errMsg) sqlite3_free(errMsg);
        return false;
    }
    return true;
}

bool MessageStore::prepareStatements(std::string& outErr) {
    const char* sqlInsert =
        "INSERT INTO messages (id, msg_id, conv_type, sender, sender_user_id, recipient, recipient_user_id, direct_pair, room_name, room_instance_id, content, created_at, attachment_id) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);";

    int rc = sqlite3_prepare_v2(m_db, sqlInsert, -1, &m_stmtInsert, nullptr);
    if (rc != SQLITE_OK) {
        outErr = sqlite3_errmsg(m_db);
        return false;
    }
    return true;
}

bool MessageStore::init(std::string& outErr) {
    std::lock_guard<std::mutex> lock(m_mutex);

    int flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX;
    int rc = sqlite3_open_v2(m_dbPath.c_str(), &m_db, flags, nullptr);
    if (rc != SQLITE_OK) {
        outErr = (m_db != nullptr) ? sqlite3_errmsg(m_db) : "Failed to open SQLite database";
        if (m_db) {
            sqlite3_close_v2(m_db);
            m_db = nullptr;
        }
        return false;
    }

    if (!executeSchema(outErr)) {
        sqlite3_close_v2(m_db);
        m_db = nullptr;
        return false;
    }

    // Precompute the dummy verifier before accepting clients so unknown-user
    // logins perform one Argon2id verification, just like wrong-password logins.
    {
        std::lock_guard<std::mutex> hashLock(g_argonMutex);
        if (dummyPasswordHash().empty()) {
            outErr = "Failed to initialize password verification";
            sqlite3_close_v2(m_db);
            m_db = nullptr;
            return false;
        }
    }

    // Retrieve high-water mark for message IDs
    const char* sqlMaxId = "SELECT COALESCE(MAX(id), 0) FROM messages;";
    sqlite3_stmt* stmtMax = nullptr;
    if (sqlite3_prepare_v2(m_db, sqlMaxId, -1, &stmtMax, nullptr) == SQLITE_OK) {
        if (sqlite3_step(stmtMax) == SQLITE_ROW) {
            m_lastId = sqlite3_column_int64(stmtMax, 0);
        }
        sqlite3_finalize(stmtMax);
    }

    // Retrieve high-water mark for room instance IDs
    const char* sqlMaxRoom = "SELECT COALESCE(MAX(room_instance_id), 0) FROM messages;";
    stmtMax = nullptr;
    if (sqlite3_prepare_v2(m_db, sqlMaxRoom, -1, &stmtMax, nullptr) == SQLITE_OK) {
        if (sqlite3_step(stmtMax) == SQLITE_ROW) {
            m_lastRoomInstanceId = sqlite3_column_int64(stmtMax, 0);
        }
        sqlite3_finalize(stmtMax);
    }

    if (!prepareStatements(outErr)) {
        finalizeStatements();
        sqlite3_close_v2(m_db);
        m_db = nullptr;
        return false;
    }

    return true;
}

namespace {
void linkAttachmentToMessage(sqlite3* db, const std::string& attachmentId, const std::string& msgId) {
    if (attachmentId.empty()) return;
    sqlite3_stmt* stmt = nullptr;
    const char* sql = "UPDATE attachments SET msg_id = ? WHERE attachment_id = ?;";
    if (sqlite3_prepare_v2(db, sql, -1, &stmt, nullptr) == SQLITE_OK) {
        sqlite3_bind_text(stmt, 1, msgId.c_str(), -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(stmt, 2, attachmentId.c_str(), -1, SQLITE_TRANSIENT);
        sqlite3_step(stmt);
        sqlite3_finalize(stmt);
    }
}

void readAttachmentColumns(sqlite3_stmt* stmt, int baseCol, protocol::AttachmentMetadata& outAtt) {
    const unsigned char* attId = sqlite3_column_text(stmt, baseCol);
    if (!attId) return;
    outAtt.attachmentId = reinterpret_cast<const char*>(attId);
    const unsigned char* fname = sqlite3_column_text(stmt, baseCol + 1);
    if (fname) outAtt.filename = reinterpret_cast<const char*>(fname);
    const unsigned char* mime = sqlite3_column_text(stmt, baseCol + 2);
    if (mime) outAtt.mimeType = reinterpret_cast<const char*>(mime);
    const unsigned char* cat = sqlite3_column_text(stmt, baseCol + 3);
    if (cat) outAtt.category = reinterpret_cast<const char*>(cat);
    outAtt.sizeBytes = sqlite3_column_int64(stmt, baseCol + 4);
    const unsigned char* sha = sqlite3_column_text(stmt, baseCol + 5);
    if (sha) outAtt.sha256 = reinterpret_cast<const char*>(sha);
    outAtt.createdAt = sqlite3_column_int64(stmt, baseCol + 6);
    const unsigned char* up = sqlite3_column_text(stmt, baseCol + 7);
    if (up) outAtt.uploader = reinterpret_cast<const char*>(up);
}
} // namespace

bool MessageStore::registerAttachment(const protocol::AttachmentMetadata& att,
                                      int64_t uploaderUserId,
                                      const std::string& uploaderUsername,
                                      std::string& outErr) {
    int64_t targetUserId = 0;
    std::string canonTarget = att.targetUser;
    if (att.convType == "direct" && !att.targetUser.empty()) {
        std::string findErr;
        findAccount(att.targetUser, targetUserId, canonTarget, findErr);
    }

    std::lock_guard<std::mutex> lock(m_mutex);
    if (!m_db) {
        outErr = "Database not initialized";
        return false;
    }

    sqlite3_stmt* stmt = nullptr;
    const char* sql =
        "INSERT INTO attachments (attachment_id, uploader_user_id, uploader_username, original_filename, mime_type, category, file_size, storage_path, sha256, created_at, conv_type, target_username, target_user_id, room_name) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);";
    if (sqlite3_prepare_v2(m_db, sql, -1, &stmt, nullptr) != SQLITE_OK) {
        outErr = sqlite3_errmsg(m_db);
        return false;
    }

    sqlite3_bind_text(stmt, 1, att.attachmentId.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(stmt, 2, uploaderUserId);
    sqlite3_bind_text(stmt, 3, uploaderUsername.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(stmt, 4, att.filename.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(stmt, 5, att.mimeType.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(stmt, 6, att.category.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(stmt, 7, att.sizeBytes);
    sqlite3_bind_text(stmt, 8, att.storagePath.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(stmt, 9, att.sha256.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(stmt, 10, att.createdAt);
    sqlite3_bind_text(stmt, 11, att.convType.empty() ? "public" : att.convType.c_str(), -1, SQLITE_TRANSIENT);
    if (!canonTarget.empty()) sqlite3_bind_text(stmt, 12, canonTarget.c_str(), -1, SQLITE_TRANSIENT);
    else sqlite3_bind_null(stmt, 12);
    if (targetUserId > 0) sqlite3_bind_int64(stmt, 13, targetUserId);
    else sqlite3_bind_null(stmt, 13);
    if (!att.roomName.empty()) sqlite3_bind_text(stmt, 14, att.roomName.c_str(), -1, SQLITE_TRANSIENT);
    else sqlite3_bind_null(stmt, 14);

    int rc = sqlite3_step(stmt);
    if (rc != SQLITE_DONE) {
        outErr = sqlite3_errmsg(m_db);
        sqlite3_finalize(stmt);
        return false;
    }
    sqlite3_finalize(stmt);
    return true;
}

bool MessageStore::getAttachment(const std::string& attachmentId,
                                 protocol::AttachmentMetadata& outAtt,
                                 int64_t& outUploaderUserId,
                                 int64_t& outTargetUserId,
                                 std::string& outErr) const {
    outAtt = protocol::AttachmentMetadata{};
    outUploaderUserId = 0;
    outTargetUserId = 0;

    std::lock_guard<std::mutex> lock(m_mutex);
    if (!m_db) {
        outErr = "Database not initialized";
        return false;
    }

    sqlite3_stmt* stmt = nullptr;
    const char* sql =
        "SELECT attachment_id, uploader_user_id, uploader_username, original_filename, mime_type, category, file_size, storage_path, sha256, created_at, conv_type, target_username, target_user_id, room_name, msg_id "
        "FROM attachments WHERE attachment_id = ? LIMIT 1;";
    if (sqlite3_prepare_v2(m_db, sql, -1, &stmt, nullptr) != SQLITE_OK) {
        outErr = sqlite3_errmsg(m_db);
        return false;
    }

    sqlite3_bind_text(stmt, 1, attachmentId.c_str(), -1, SQLITE_TRANSIENT);
    int rc = sqlite3_step(stmt);
    if (rc == SQLITE_ROW) {
        auto colStr = [&](int idx) -> std::string {
            const unsigned char* p = sqlite3_column_text(stmt, idx);
            return p ? reinterpret_cast<const char*>(p) : "";
        };
        outAtt.attachmentId = colStr(0);
        outUploaderUserId = sqlite3_column_int64(stmt, 1);
        outAtt.uploader = colStr(2);
        outAtt.filename = colStr(3);
        outAtt.mimeType = colStr(4);
        outAtt.category = colStr(5);
        outAtt.sizeBytes = sqlite3_column_int64(stmt, 6);
        outAtt.storagePath = colStr(7);
        outAtt.sha256 = colStr(8);
        outAtt.createdAt = sqlite3_column_int64(stmt, 9);
        outAtt.convType = colStr(10);
        outAtt.targetUser = colStr(11);
        outTargetUserId = sqlite3_column_int64(stmt, 12);
        outAtt.roomName = colStr(13);
        outAtt.msgId = colStr(14);
        sqlite3_finalize(stmt);
        return true;
    }
    sqlite3_finalize(stmt);
    return false;
}

bool MessageStore::storePublicMessage(const std::string& sender,
                                     int64_t senderUserId,
                                     const std::string& content,
                                     int64_t timestamp,
                                     std::string& outMsgId,
                                     std::string& outErr,
                                     const std::string& attachmentId) {
    if (m_simulateFailure.load() || std::getenv("CHAT_SIMULATE_STORAGE_FAILURE") != nullptr) {
        outErr = "Simulated storage failure";
        return false;
    }

    std::lock_guard<std::mutex> lock(m_mutex);
    if (!m_db || !m_stmtInsert) {
        outErr = "Database not initialized";
        return false;
    }

    int64_t nextId = ++m_lastId;
    std::string msgId = "msg-" + std::to_string(nextId);

    sqlite3_reset(m_stmtInsert);
    sqlite3_clear_bindings(m_stmtInsert);

    sqlite3_bind_int64(m_stmtInsert, 1, nextId);
    sqlite3_bind_text(m_stmtInsert, 2, msgId.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(m_stmtInsert, 3, "public", -1, SQLITE_STATIC);
    sqlite3_bind_text(m_stmtInsert, 4, sender.c_str(), -1, SQLITE_TRANSIENT);
    if (senderUserId > 0) sqlite3_bind_int64(m_stmtInsert, 5, senderUserId);
    else sqlite3_bind_null(m_stmtInsert, 5);
    sqlite3_bind_null(m_stmtInsert, 6); // recipient
    sqlite3_bind_null(m_stmtInsert, 7); // recipient_user_id
    sqlite3_bind_null(m_stmtInsert, 8); // direct_pair
    sqlite3_bind_null(m_stmtInsert, 9); // room_name
    sqlite3_bind_int64(m_stmtInsert, 10, 0); // room_instance_id
    sqlite3_bind_text(m_stmtInsert, 11, content.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(m_stmtInsert, 12, timestamp);
    if (!attachmentId.empty()) sqlite3_bind_text(m_stmtInsert, 13, attachmentId.c_str(), -1, SQLITE_TRANSIENT);
    else sqlite3_bind_null(m_stmtInsert, 13);

    int rc = sqlite3_step(m_stmtInsert);
    if (rc != SQLITE_DONE) {
        outErr = sqlite3_errmsg(m_db);
        sqlite3_reset(m_stmtInsert);
        sqlite3_clear_bindings(m_stmtInsert);
        return false;
    }

    sqlite3_reset(m_stmtInsert);
    sqlite3_clear_bindings(m_stmtInsert);
    linkAttachmentToMessage(m_db, attachmentId, msgId);

    outMsgId = msgId;
    return true;
}

bool MessageStore::storeDirectMessage(const std::string& sender,
                                     int64_t senderUserId,
                                     const std::string& recipient,
                                     int64_t recipientUserId,
                                     const std::string& content,
                                     int64_t timestamp,
                                     std::string& outMsgId,
                                     std::string& outErr,
                                     const std::string& attachmentId) {
    if (m_simulateFailure.load() || std::getenv("CHAT_SIMULATE_STORAGE_FAILURE") != nullptr) {
        outErr = "Simulated storage failure";
        return false;
    }

    std::lock_guard<std::mutex> lock(m_mutex);
    if (!m_db || !m_stmtInsert) {
        outErr = "Database not initialized";
        return false;
    }

    int64_t nextId = ++m_lastId;
    std::string msgId = "msg-" + std::to_string(nextId);
    const int64_t firstId = std::min(senderUserId, recipientUserId);
    const int64_t secondId = std::max(senderUserId, recipientUserId);
    std::string pair = std::to_string(firstId) + ":" + std::to_string(secondId);

    sqlite3_reset(m_stmtInsert);
    sqlite3_clear_bindings(m_stmtInsert);

    sqlite3_bind_int64(m_stmtInsert, 1, nextId);
    sqlite3_bind_text(m_stmtInsert, 2, msgId.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(m_stmtInsert, 3, "direct", -1, SQLITE_STATIC);
    sqlite3_bind_text(m_stmtInsert, 4, sender.c_str(), -1, SQLITE_TRANSIENT);
    if (senderUserId > 0) sqlite3_bind_int64(m_stmtInsert, 5, senderUserId);
    else sqlite3_bind_null(m_stmtInsert, 5);
    sqlite3_bind_text(m_stmtInsert, 6, recipient.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(m_stmtInsert, 7, recipientUserId);
    sqlite3_bind_text(m_stmtInsert, 8, pair.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_null(m_stmtInsert, 9); // room_name
    sqlite3_bind_int64(m_stmtInsert, 10, 0); // room_instance_id
    sqlite3_bind_text(m_stmtInsert, 11, content.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(m_stmtInsert, 12, timestamp);
    if (!attachmentId.empty()) sqlite3_bind_text(m_stmtInsert, 13, attachmentId.c_str(), -1, SQLITE_TRANSIENT);
    else sqlite3_bind_null(m_stmtInsert, 13);

    int rc = sqlite3_step(m_stmtInsert);
    if (rc != SQLITE_DONE) {
        outErr = sqlite3_errmsg(m_db);
        sqlite3_reset(m_stmtInsert);
        sqlite3_clear_bindings(m_stmtInsert);
        return false;
    }

    sqlite3_reset(m_stmtInsert);
    sqlite3_clear_bindings(m_stmtInsert);
    linkAttachmentToMessage(m_db, attachmentId, msgId);

    outMsgId = msgId;
    return true;
}

bool MessageStore::storeRoomMessage(const std::string& sender,
                                   int64_t senderUserId,
                                   const std::string& roomName,
                                   int64_t roomInstanceId,
                                   const std::string& content,
                                   int64_t timestamp,
                                   std::string& outMsgId,
                                   std::string& outErr,
                                   const std::string& attachmentId) {
    if (m_simulateFailure.load() || std::getenv("CHAT_SIMULATE_STORAGE_FAILURE") != nullptr) {
        outErr = "Simulated storage failure";
        return false;
    }

    std::lock_guard<std::mutex> lock(m_mutex);
    if (!m_db || !m_stmtInsert) {
        outErr = "Database not initialized";
        return false;
    }

    int64_t nextId = ++m_lastId;
    std::string msgId = "msg-" + std::to_string(nextId);

    sqlite3_reset(m_stmtInsert);
    sqlite3_clear_bindings(m_stmtInsert);

    sqlite3_bind_int64(m_stmtInsert, 1, nextId);
    sqlite3_bind_text(m_stmtInsert, 2, msgId.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_text(m_stmtInsert, 3, "room", -1, SQLITE_STATIC);
    sqlite3_bind_text(m_stmtInsert, 4, sender.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(m_stmtInsert, 5, senderUserId);
    sqlite3_bind_null(m_stmtInsert, 6); // recipient
    sqlite3_bind_null(m_stmtInsert, 7); // recipient_user_id
    sqlite3_bind_null(m_stmtInsert, 8); // direct_pair
    sqlite3_bind_text(m_stmtInsert, 9, roomName.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(m_stmtInsert, 10, roomInstanceId);
    sqlite3_bind_text(m_stmtInsert, 11, content.c_str(), -1, SQLITE_TRANSIENT);
    sqlite3_bind_int64(m_stmtInsert, 12, timestamp);
    if (!attachmentId.empty()) sqlite3_bind_text(m_stmtInsert, 13, attachmentId.c_str(), -1, SQLITE_TRANSIENT);
    else sqlite3_bind_null(m_stmtInsert, 13);

    int rc = sqlite3_step(m_stmtInsert);
    if (rc != SQLITE_DONE) {
        outErr = sqlite3_errmsg(m_db);
        sqlite3_reset(m_stmtInsert);
        sqlite3_clear_bindings(m_stmtInsert);
        return false;
    }

    sqlite3_reset(m_stmtInsert);
    sqlite3_clear_bindings(m_stmtInsert);
    linkAttachmentToMessage(m_db, attachmentId, msgId);

    outMsgId = msgId;
    return true;
}

bool MessageStore::getPublicHistory(int limit,
                                   std::string_view beforeId,
                                   std::string_view afterId,
                                   std::vector<protocol::HistoryItem>& outItems,
                                   bool& outHasMore,
                                   std::string& outErr) {
    std::lock_guard<std::mutex> lock(m_mutex);
    if (!m_db) {
        outErr = "Database not initialized";
        return false;
    }

    int pageLimit = (limit > 0) ? limit : protocol::DEFAULT_HISTORY_LIMIT;
    if (pageLimit > protocol::MAX_HISTORY_LIMIT) pageLimit = protocol::MAX_HISTORY_LIMIT;
    int fetchLimit = pageLimit + 1;

    int64_t bId = parseCursorId(beforeId);
    int64_t aId = parseCursorId(afterId);

    std::ostringstream sql;
    sql << "SELECT m.msg_id, m.conv_type, m.sender, m.content, m.created_at, m.id, "
        << "a.attachment_id, a.original_filename, a.mime_type, a.category, a.file_size, a.sha256, a.created_at, a.uploader_username "
        << "FROM messages m LEFT JOIN attachments a ON m.attachment_id = a.attachment_id "
        << "WHERE m.conv_type = 'public' ";
    bool isDesc = true;
    if (bId > 0) {
        sql << "AND m.id < ? ORDER BY m.id DESC LIMIT ?;";
        isDesc = true;
    } else if (aId > 0) {
        sql << "AND m.id > ? ORDER BY m.id ASC LIMIT ?;";
        isDesc = false;
    } else {
        sql << "ORDER BY m.id DESC LIMIT ?;";
        isDesc = true;
    }

    sqlite3_stmt* stmt = nullptr;
    int rc = sqlite3_prepare_v2(m_db, sql.str().c_str(), -1, &stmt, nullptr);
    if (rc != SQLITE_OK) {
        outErr = sqlite3_errmsg(m_db);
        return false;
    }

    int bindIdx = 1;
    if (bId > 0) {
        sqlite3_bind_int64(stmt, bindIdx++, bId);
    } else if (aId > 0) {
        sqlite3_bind_int64(stmt, bindIdx++, aId);
    }
    sqlite3_bind_int(stmt, bindIdx++, fetchLimit);

    outItems.clear();
    outHasMore = false;

    while (sqlite3_step(stmt) == SQLITE_ROW) {
        protocol::HistoryItem item;
        item.msgId = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 0));
        item.type = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 1));
        item.from = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 2));
        item.content = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 3));
        item.timestamp = sqlite3_column_int64(stmt, 4);
        readAttachmentColumns(stmt, 6, item.attachment);

        outItems.push_back(std::move(item));
    }
    sqlite3_finalize(stmt);

    if (static_cast<int>(outItems.size()) > pageLimit) {
        outHasMore = true;
        outItems.pop_back();
    }

    if (isDesc) {
        std::reverse(outItems.begin(), outItems.end());
    }

    return true;
}

bool MessageStore::getDirectHistory(int64_t user1Id,
                                   int64_t user2Id,
                                   int limit,
                                   std::string_view beforeId,
                                   std::string_view afterId,
                                   std::vector<protocol::HistoryItem>& outItems,
                                   bool& outHasMore,
                                   std::string& outErr) {
    std::lock_guard<std::mutex> lock(m_mutex);
    if (!m_db) {
        outErr = "Database not initialized";
        return false;
    }

    int pageLimit = (limit > 0) ? limit : protocol::DEFAULT_HISTORY_LIMIT;
    if (pageLimit > protocol::MAX_HISTORY_LIMIT) pageLimit = protocol::MAX_HISTORY_LIMIT;
    int fetchLimit = pageLimit + 1;

    int64_t bId = parseCursorId(beforeId);
    int64_t aId = parseCursorId(afterId);

    std::ostringstream sql;
    sql << "SELECT m.msg_id, m.conv_type, m.sender, m.recipient, m.content, m.created_at, m.id, "
        << "a.attachment_id, a.original_filename, a.mime_type, a.category, a.file_size, a.sha256, a.created_at, a.uploader_username "
        << "FROM messages m LEFT JOIN attachments a ON m.attachment_id = a.attachment_id "
        << "WHERE m.conv_type = 'direct' AND ((m.sender_user_id = ? AND m.recipient_user_id = ?) OR (m.sender_user_id = ? AND m.recipient_user_id = ?)) ";
    bool isDesc = true;
    if (bId > 0) {
        sql << "AND m.id < ? ORDER BY m.id DESC LIMIT ?;";
        isDesc = true;
    } else if (aId > 0) {
        sql << "AND m.id > ? ORDER BY m.id ASC LIMIT ?;";
        isDesc = false;
    } else {
        sql << "ORDER BY m.id DESC LIMIT ?;";
        isDesc = true;
    }

    sqlite3_stmt* stmt = nullptr;
    int rc = sqlite3_prepare_v2(m_db, sql.str().c_str(), -1, &stmt, nullptr);
    if (rc != SQLITE_OK) {
        outErr = sqlite3_errmsg(m_db);
        return false;
    }

    int bindIdx = 1;
    sqlite3_bind_int64(stmt, bindIdx++, user1Id);
    sqlite3_bind_int64(stmt, bindIdx++, user2Id);
    sqlite3_bind_int64(stmt, bindIdx++, user2Id);
    sqlite3_bind_int64(stmt, bindIdx++, user1Id);
    if (bId > 0) {
        sqlite3_bind_int64(stmt, bindIdx++, bId);
    } else if (aId > 0) {
        sqlite3_bind_int64(stmt, bindIdx++, aId);
    }
    sqlite3_bind_int(stmt, bindIdx++, fetchLimit);

    outItems.clear();
    outHasMore = false;

    while (sqlite3_step(stmt) == SQLITE_ROW) {
        protocol::HistoryItem item;
        item.msgId = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 0));
        item.type = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 1));
        item.from = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 2));
        const unsigned char* recText = sqlite3_column_text(stmt, 3);
        if (recText) item.to = reinterpret_cast<const char*>(recText);
        item.content = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 4));
        item.timestamp = sqlite3_column_int64(stmt, 5);
        readAttachmentColumns(stmt, 7, item.attachment);

        outItems.push_back(std::move(item));
    }
    sqlite3_finalize(stmt);

    if (static_cast<int>(outItems.size()) > pageLimit) {
        outHasMore = true;
        outItems.pop_back();
    }

    if (isDesc) {
        std::reverse(outItems.begin(), outItems.end());
    }

    return true;
}

bool MessageStore::getRoomHistory(int64_t roomInstanceId,
                                 int limit,
                                 std::string_view beforeId,
                                 std::string_view afterId,
                                 std::vector<protocol::HistoryItem>& outItems,
                                 bool& outHasMore,
                                 std::string& outErr) {
    std::lock_guard<std::mutex> lock(m_mutex);
    if (!m_db) {
        outErr = "Database not initialized";
        return false;
    }

    int pageLimit = (limit > 0) ? limit : protocol::DEFAULT_HISTORY_LIMIT;
    if (pageLimit > protocol::MAX_HISTORY_LIMIT) pageLimit = protocol::MAX_HISTORY_LIMIT;
    int fetchLimit = pageLimit + 1;

    int64_t bId = parseCursorId(beforeId);
    int64_t aId = parseCursorId(afterId);

    std::ostringstream sql;
    sql << "SELECT m.msg_id, m.conv_type, m.sender, m.room_name, m.content, m.created_at, m.id, "
        << "a.attachment_id, a.original_filename, a.mime_type, a.category, a.file_size, a.sha256, a.created_at, a.uploader_username "
        << "FROM messages m LEFT JOIN attachments a ON m.attachment_id = a.attachment_id "
        << "WHERE m.conv_type = 'room' AND m.room_instance_id = ? ";
    bool isDesc = true;
    if (bId > 0) {
        sql << "AND m.id < ? ORDER BY m.id DESC LIMIT ?;";
        isDesc = true;
    } else if (aId > 0) {
        sql << "AND m.id > ? ORDER BY m.id ASC LIMIT ?;";
        isDesc = false;
    } else {
        sql << "ORDER BY m.id DESC LIMIT ?;";
        isDesc = true;
    }

    sqlite3_stmt* stmt = nullptr;
    int rc = sqlite3_prepare_v2(m_db, sql.str().c_str(), -1, &stmt, nullptr);
    if (rc != SQLITE_OK) {
        outErr = sqlite3_errmsg(m_db);
        return false;
    }

    int bindIdx = 1;
    sqlite3_bind_int64(stmt, bindIdx++, roomInstanceId);
    if (bId > 0) {
        sqlite3_bind_int64(stmt, bindIdx++, bId);
    } else if (aId > 0) {
        sqlite3_bind_int64(stmt, bindIdx++, aId);
    }
    sqlite3_bind_int(stmt, bindIdx++, fetchLimit);

    outItems.clear();
    outHasMore = false;

    while (sqlite3_step(stmt) == SQLITE_ROW) {
        protocol::HistoryItem item;
        item.msgId = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 0));
        item.type = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 1));
        item.from = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 2));
        const unsigned char* rName = sqlite3_column_text(stmt, 3);
        if (rName) item.room = reinterpret_cast<const char*>(rName);
        item.content = reinterpret_cast<const char*>(sqlite3_column_text(stmt, 4));
        item.timestamp = sqlite3_column_int64(stmt, 5);
        readAttachmentColumns(stmt, 7, item.attachment);

        outItems.push_back(std::move(item));
    }
    sqlite3_finalize(stmt);

    if (static_cast<int>(outItems.size()) > pageLimit) {
        outHasMore = true;
        outItems.pop_back();
    }

    if (isDesc) {
        std::reverse(outItems.begin(), outItems.end());
    }

    return true;
}
