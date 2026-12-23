-- 索引库：文档元信息 + 全文索引。正文在 content 分片库里，用 n 关联。
CREATE TABLE IF NOT EXISTS sources (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    doc_count   INTEGER NOT NULL DEFAULT 0,
    last_synced TEXT
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS docs (
    n            INTEGER PRIMARY KEY,
    id           TEXT NOT NULL UNIQUE,
    source_id    TEXT NOT NULL,
    path         TEXT NOT NULL,
    path_depth   INTEGER NOT NULL,
    title        TEXT NOT NULL,
    api_path     TEXT,
    dev_mode     TEXT,
    doc_type     TEXT NOT NULL,
    source_url   TEXT,
    last_updated TEXT,
    synced_at    TEXT NOT NULL,
    updated_at   TEXT NOT NULL,  -- COALESCE(last_updated, synced_at)，供 /recent 走索引
    hash         TEXT NOT NULL   -- 整行内容的哈希，导入脚本据此判断是否有变化
);
CREATE INDEX IF NOT EXISTS idx_docs_path ON docs(source_id, path);
CREATE INDEX IF NOT EXISTS idx_docs_updated ON docs(updated_at);

-- contentless：只存倒排索引，不存原文
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
    title, content,
    content='', contentless_delete=1,
    tokenize='unicode61 remove_diacritics 2'
);

-- 接口路径单独建索引，避免 LIKE '%...%' 每次扫全表消耗 D1 读额度
CREATE VIRTUAL TABLE IF NOT EXISTS docs_api_fts USING fts5(
    api_path,
    content='', contentless_delete=1,
    tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS error_codes (
    code   TEXT PRIMARY KEY,
    doc_id TEXT
) WITHOUT ROWID;

-- 各源一级分类的文档数，导入时算好
CREATE TABLE IF NOT EXISTS categories (
    source_id TEXT NOT NULL,
    category  TEXT NOT NULL,
    cnt       INTEGER NOT NULL,
    PRIMARY KEY (source_id, category)
) WITHOUT ROWID;
