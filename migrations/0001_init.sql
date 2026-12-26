CREATE TABLE IF NOT EXISTS pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  indexed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pages_host ON pages(host);

CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
  url UNINDEXED,
  title,
  description,
  content,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS crawl_jobs (
  id TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  robots_txt TEXT NOT NULL DEFAULT '',
  max_pages INTEGER NOT NULL,
  crawl_delay_ms INTEGER NOT NULL DEFAULT 1200,
  done_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running',
  message TEXT NOT NULL DEFAULT 'Подготовка…',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crawl_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  UNIQUE(job_id, url)
);

CREATE INDEX IF NOT EXISTS idx_queue_job_status ON crawl_queue(job_id, status, id);
CREATE INDEX IF NOT EXISTS idx_jobs_created ON crawl_jobs(created_at);
