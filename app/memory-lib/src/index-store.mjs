// memory-lib D5.1 — owned SQLite index. Never opens or modifies the legacy ledger.
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { walkFiles, parseFrontmatter } from "./read-only-core.mjs";
import { chunkDocument } from "./chunker.mjs";
import {
  deleteRecallDfDocument,
  ensureRecallDfSchema,
  recallDfDocumentCurrent,
  upsertRecallDfDocument,
} from "./recall-df-index.mjs";
const CREDENTIAL_RE = /(?:sk-[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})/u;
function containsCredentialSensitiveText(text) { return CREDENTIAL_RE.test(String(text ?? "")); }
const LOCAL_PATH_RE = /[A-Za-z]:\\[^\r\n\s]+/gu;
function redactSensitiveText(text) { return String(text ?? "").replace(LOCAL_PATH_RE, "路径（已省略）").replace(CREDENTIAL_RE, "[REDACTED]"); }

// Searchable containers. Raw conversation evidence is indexed as a separate low-priority tier.
const REL_ROOTS = ["curated/shared", "curated/agents", "project-state", "tools-memory", "plans", "profile", "evidence/documents", "evidence/conversations"];
const INDEX_REL = path.join("indexes", "sqlite", "memory-lib-index.sqlite");
// stats() 结果缓存（30s）：健康检查轮询不应每次重算 15k 文件的 sha256。
const STATS_CACHE = new Map();
function sha(value) { return crypto.createHash("sha256").update(value).digest("hex"); }
function id(prefix, value) { return `${prefix}_${sha(value).slice(0, 24)}`; }
function posix(value) { return String(value).split(path.sep).join("/"); }

// ── 检索前置过滤：从路径 + frontmatter 抽出主体维度 ──────────────────────
// 与 src/visibility.mjs::canSeePath 的判定语义保持一一对应（缺省可见性按 container 推导）。
function containerForRel(rel) {
  const p = posix(rel);
  if (p.startsWith("curated/shared/")) return "long-term";
  if (p.startsWith("curated/agents/")) return "role";
  if (p.startsWith("project-state/")) return "project";
  if (p.startsWith("tools-memory/")) return "tool";
  if (p.startsWith("plans/")) return "plan";
  if (p.startsWith("profile/")) return "long-term";
  if (p.startsWith("evidence/documents/")) return "knowledge";
  if (p.startsWith("evidence/conversations/")) return "evidence";
  return null;
}

function unquote(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "string" ? parsed : text;
  } catch {
    return text;
  }
}

function defaultVisibilityForContainer(container) {
  if (container === "project") return "project";
  if (container === "tool" || container === "knowledge") return "platform";
  if (container === "role") return "role";
  return "private";
}

export function principalRowFromText(rel, text) {
  const container = containerForRel(rel);
  if (!container) return null;
  let frontmatter = {};
  try { frontmatter = parseFrontmatter(String(text ?? "")).frontmatter ?? {}; } catch { frontmatter = {}; }
  return {
    path: posix(rel),
    container,
    visibility: unquote(frontmatter.visibility) ?? defaultVisibilityForContainer(container),
    // 兼容 camelCase：对话证据文件用的是 groupId/userId/agentId（canSeePath 也认这两种写法）
    group_id: unquote(frontmatter.group_id ?? frontmatter.groupId),
    user_id: unquote(frontmatter.user_id ?? frontmatter.userId),
    agent_id: unquote(frontmatter.agent_id ?? frontmatter.agentId),
    role_id: unquote(frontmatter.role_id ?? frontmatter.roleId),
    project: unquote(frontmatter.project ?? frontmatter.project_id),
    tenant_id: unquote(frontmatter.tenant_id ?? frontmatter.tenantId),
  };
}

function upsertFilePrincipal(db, row) {
  if (!row) return;
  db.prepare(`INSERT INTO file_principals(path,container,visibility,group_id,user_id,agent_id,role_id,project,tenant_id)
    VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(path) DO UPDATE SET container=excluded.container,visibility=excluded.visibility,group_id=excluded.group_id,user_id=excluded.user_id,agent_id=excluded.agent_id,role_id=excluded.role_id,project=excluded.project,tenant_id=excluded.tenant_id`)
    .run(row.path, row.container, row.visibility, row.group_id, row.user_id, row.agent_id, row.role_id, row.project, row.tenant_id);
}

export function indexPathFor(dataRoot) { return path.join(dataRoot, INDEX_REL); }

function ensureSchema(db) {
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY,path TEXT NOT NULL UNIQUE,sha256 TEXT NOT NULL,size_bytes INTEGER NOT NULL,mtime REAL NOT NULL,status TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chunks (id TEXT PRIMARY KEY,file_id TEXT NOT NULL,chunk_index INTEGER NOT NULL,heading TEXT,text TEXT NOT NULL,start_offset INTEGER NOT NULL,end_offset INTEGER NOT NULL,token_estimate INTEGER NOT NULL,content_hash TEXT NOT NULL,UNIQUE(file_id,chunk_index));
    CREATE TABLE IF NOT EXISTS embeddings (chunk_id TEXT PRIMARY KEY,backend TEXT NOT NULL,model TEXT NOT NULL,dimension INTEGER NOT NULL,vector_blob BLOB,content_hash TEXT NOT NULL,vector_status TEXT NOT NULL,indexed_at TEXT,stale_reason TEXT);
    CREATE INDEX IF NOT EXISTS idx_files_status ON files(status);
    CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_id);
    CREATE INDEX IF NOT EXISTS idx_embeddings_status ON embeddings(vector_status);
    CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    -- 检索前置过滤用的主体维度：路径根只回答"在哪个目录"，回答不了"这条记录属于谁"。
    -- 值在索引时从 frontmatter 抽出来，检索 SQL 先按它筛，返回后仍由 canSeePath 复核。
    CREATE TABLE IF NOT EXISTS file_principals (path TEXT PRIMARY KEY, container TEXT, visibility TEXT, group_id TEXT, user_id TEXT, agent_id TEXT, role_id TEXT, project TEXT, tenant_id TEXT);
    CREATE INDEX IF NOT EXISTS idx_fp_visibility ON file_principals(visibility);
    CREATE INDEX IF NOT EXISTS idx_fp_container ON file_principals(container);
    CREATE INDEX IF NOT EXISTS idx_fp_user ON file_principals(user_id);
    CREATE INDEX IF NOT EXISTS idx_fp_agent ON file_principals(agent_id);
    CREATE INDEX IF NOT EXISTS idx_fp_role ON file_principals(role_id);`);
  const fts = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='fts_chunks'").get();
  const migrated = Boolean(fts && !/tokenize\s*=\s*["']trigram["']/iu.test(String(fts.sql)));
  if (migrated) db.exec("DROP TABLE fts_chunks");
  db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS fts_chunks USING fts5(chunk_id UNINDEXED,path UNINDEXED,heading,text, tokenize="trigram");');
  ensureRecallDfSchema(db);
  return migrated;
}
function parseVector(data, dimension) {
  const vector = data?.embedding;
  if (!Array.isArray(vector) || vector.length !== dimension || vector.some((v) => !Number.isFinite(Number(v)))) return null;
  return Buffer.from(new Float32Array(vector.map(Number)).buffer);
}
async function embed(text, { endpoint, model, dimension, fetchImpl }) {
  const res = await fetchImpl(`${endpoint}/api/embeddings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, prompt: text }) });
  if (!res?.ok) throw new Error(`embedding HTTP ${res?.status ?? "error"}`);
  const vector = parseVector(await res.json(), dimension);
  if (!vector) throw new Error(`invalid embedding dimension (expected ${dimension})`);
  return vector;
}

export function createIndexStore({ dataRoot, ollama = {}, fetchImpl = globalThis.fetch, onError = null } = {}) {
  if (!dataRoot) throw new Error("index-store: dataRoot is required");
  const dbPath = indexPathFor(dataRoot);
  const embeddingConfig = { endpoint: ollama.endpoint ?? "http://127.0.0.1:11434", model: ollama.model ?? "bge-m3", dimension: Number(ollama.dimension ?? 1024) };

  async function scanFiles(paths = null) {
    if (Array.isArray(paths)) {
      const found = [];
      for (const candidate of paths) {
        const filePath = path.resolve(String(candidate));
        const rel = posix(path.relative(dataRoot, filePath));
        if (!rel || rel.startsWith("../") || !REL_ROOTS.some((root) => rel === root || rel.startsWith(`${root}/`))) continue;
        const stat = await fs.stat(filePath).catch(() => null);
        if (!stat?.isFile() || path.extname(filePath).toLowerCase() !== ".md" || path.basename(filePath).toLowerCase() === "readme.md" || rel.split("/").some((part) => part.startsWith("_"))) continue;
        found.push({ path: filePath, rel });
      }
      return [...new Map(found.map((f) => [f.rel, f])).values()].sort((a, b) => a.rel.localeCompare(b.rel));
    }
    const found = [];
    for (const relRoot of REL_ROOTS) {
      const root = path.join(dataRoot, ...relRoot.split("/"));
      for (const filePath of await walkFiles(root, [".md"])) {
        const rel = posix(path.relative(dataRoot, filePath));
        if (path.basename(filePath).toLowerCase() === "readme.md" || rel.split("/").some((part) => part.startsWith("_"))) continue;
        found.push({ path: filePath, rel });
      }
    }
    return [...new Map(found.map((f) => [f.rel, f])).values()].sort((a, b) => a.rel.localeCompare(b.rel));
  }

  async function index({ rebuild = false, limit = Infinity, paths = null } = {}) {
    const started = Date.now();
    await fs.mkdir(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      const ftsMigrated = ensureSchema(db);
      const previousConfig = db.prepare("SELECT value FROM index_meta WHERE key='embedding_config'").get();
      const configValue = JSON.stringify({ model: embeddingConfig.model, dimension: embeddingConfig.dimension });
      const embeddingMigrated = previousConfig?.value !== configValue;
      if (embeddingMigrated) {
        db.prepare("DELETE FROM embeddings").run();
        db.prepare("INSERT INTO index_meta(key,value) VALUES('embedding_config',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(configValue);
      }
      const previousRows = db.prepare("SELECT id,path,sha256,status FROM files").all();
      const previous = new Map(previousRows.map((r) => [r.path, r]));
      const scanned = await scanFiles(paths);
      const seen = paths == null ? new Set(scanned.map((f) => f.rel)) : null;
      const result = { scanned: scanned.length, changed: 0, chunks: 0, embedded: 0, skippedSensitive: 0, skippedSensitivePaths: [], failed: 0, ms: 0 };
      const now = new Date().toISOString();
      let processed = 0;

      for (const entry of scanned) {
        if (processed >= limit) break;
        processed += 1;
        let fileSkipped = false;
        try {
          const text = await fs.readFile(entry.path, "utf8");
          const digest = sha(text);
          const old = previous.get(entry.rel);
          if (!rebuild && !ftsMigrated && !embeddingMigrated && old?.sha256 === digest && old.status === "active") {
            if (!recallDfDocumentCurrent(db, old.id, digest)) {
              db.exec("BEGIN IMMEDIATE");
              try {
                upsertRecallDfDocument(db, {
                  fileId: old.id,
                  relativePath: entry.rel,
                  sourceSha256: digest,
                  text,
                  complete: !containsCredentialSensitiveText(text),
                });
                db.exec("COMMIT");
              } catch (error) { db.exec("ROLLBACK"); throw error; }
            }
            upsertFilePrincipal(db, principalRowFromText(entry.rel, text));
            continue;
          }
          const stat = await fs.stat(entry.path);
          const fileId = id("file", entry.rel);
          const prepared = [];
          for (const chunk of chunkDocument(text)) {
            if (containsCredentialSensitiveText(chunk.text)) { result.skippedSensitive += 1; fileSkipped = true; continue; }
            const indexedText = redactSensitiveText(chunk.text);
            const contentHash = sha(indexedText);
            const chunkId = id("chunk", `${entry.rel}\0${chunk.chunk_index}\0${contentHash}`);
            let vector = null; let vectorError = null;
            try { vector = await embed(indexedText, { ...embeddingConfig, fetchImpl }); }
            catch (error) { vectorError = String(error?.message ?? error).slice(0, 240); result.failed += 1; onError?.({ path: entry.rel, chunk_id: chunkId, error }); }
            prepared.push({ ...chunk, text: indexedText, chunkId, contentHash, vector, vectorError });
          }

          db.exec("BEGIN IMMEDIATE");
          try {
            if (old) {
              const oldChunks = db.prepare("SELECT id FROM chunks WHERE file_id=?").all(old.id);
              for (const row of oldChunks) {
                db.prepare("DELETE FROM fts_chunks WHERE chunk_id=?").run(row.id);
                db.prepare("DELETE FROM embeddings WHERE chunk_id=?").run(row.id);
                db.prepare("DELETE FROM chunks WHERE id=?").run(row.id);
              }
            }
            db.prepare(`INSERT INTO files(id,path,sha256,size_bytes,mtime,status,updated_at) VALUES(?,?,?,?,?,'active',?)
              ON CONFLICT(path) DO UPDATE SET id=excluded.id,sha256=excluded.sha256,size_bytes=excluded.size_bytes,mtime=excluded.mtime,status='active',updated_at=excluded.updated_at`)
              .run(fileId, entry.rel, digest, stat.size, stat.mtimeMs, now);
            upsertFilePrincipal(db, principalRowFromText(entry.rel, text));
            upsertRecallDfDocument(db, {
              fileId,
              relativePath: entry.rel,
              sourceSha256: digest,
              text,
              complete: !containsCredentialSensitiveText(text),
            });
            for (const c of prepared) {
              db.prepare("INSERT INTO chunks(id,file_id,chunk_index,heading,text,start_offset,end_offset,token_estimate,content_hash) VALUES(?,?,?,?,?,?,?,?,?)")
                .run(c.chunkId, fileId, c.chunk_index, c.heading, c.text, c.start_offset, c.end_offset, c.token_estimate, c.contentHash);
              db.prepare("INSERT INTO fts_chunks(chunk_id,path,heading,text) VALUES(?,?,?,?)").run(c.chunkId, entry.rel, c.heading ?? "", c.text);
              if (c.vector) {
                db.prepare("INSERT INTO embeddings(chunk_id,backend,model,dimension,vector_blob,content_hash,vector_status,indexed_at,stale_reason) VALUES(?,'ollama',?,?,?,?,'active',?,NULL)")
                  .run(c.chunkId, embeddingConfig.model, embeddingConfig.dimension, c.vector, c.contentHash, now);
                result.embedded += 1;
              } else {
                db.prepare("INSERT INTO embeddings(chunk_id,backend,model,dimension,vector_blob,content_hash,vector_status,indexed_at,stale_reason) VALUES(?,'ollama',?,?,NULL,?,'failed',?,?)")
                  .run(c.chunkId, embeddingConfig.model, embeddingConfig.dimension, c.contentHash, now, c.vectorError ?? "embedding unavailable");
              }
              result.chunks += 1;
            }
            db.exec("COMMIT");
            result.changed += 1;
          } catch (error) { db.exec("ROLLBACK"); throw error; }
        } catch (error) { result.failed += 1; onError?.({ path: entry.rel, error }); }
        if (fileSkipped) result.skippedSensitivePaths.push(entry.rel);
      }

      // 自愈：上一轮因重启/ollama 抖动被记为 failed 的向量，每轮索引重试一次，成功就转回 active。
      // 否则一次瞬时失败（例如服务重启掐断请求）会让 health 永久 degraded，只能手动跑 repair 脚本。
      let retriedFailed = 0;
      let recoveredFailed = 0;
      if (process.env.MEMORY_INDEX_NO_RETRY !== "1") {
        const failedRows = db.prepare("SELECT e.chunk_id AS chunk_id, c.text AS text FROM embeddings e JOIN chunks c ON c.id = e.chunk_id WHERE e.vector_status = 'failed' LIMIT 200").all();
        for (const row of failedRows) {
          retriedFailed += 1;
          try {
            const vector = await embed(row.text, { ...embeddingConfig, fetchImpl });
            db.prepare("UPDATE embeddings SET vector_blob=?, vector_status='active', indexed_at=?, stale_reason=NULL WHERE chunk_id=?").run(vector, new Date().toISOString(), row.chunk_id);
            recoveredFailed += 1;
          } catch (error) { onError?.({ chunk_id: row.chunk_id, error, phase: "retry_failed" }); }
        }
      }
      result.retriedFailed = retriedFailed;
      result.recoveredFailed = recoveredFailed;

      const deleted = seen ? previousRows.filter((old) => !seen.has(old.path) && old.status !== "deleted") : [];
      if (deleted.length) {
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const old of deleted) {
            if (old.status !== "deleted") db.prepare("UPDATE files SET status='deleted',updated_at=? WHERE id=?").run(now, old.id);
            db.prepare("DELETE FROM file_principals WHERE path=?").run(old.path);
            deleteRecallDfDocument(db, old.id);
            const oldChunks = db.prepare("SELECT id FROM chunks WHERE file_id=?").all(old.id);
            for (const row of oldChunks) {
              db.prepare("DELETE FROM fts_chunks WHERE chunk_id=?").run(row.id);
              db.prepare("DELETE FROM embeddings WHERE chunk_id=?").run(row.id);
              db.prepare("DELETE FROM chunks WHERE id=?").run(row.id);
            }
          }
          db.exec("COMMIT");
        } catch (error) { db.exec("ROLLBACK"); throw error; }
      }
      result.ms = Date.now() - started;
      return result;
    } finally { db.close(); }
  }

  function withDb(fn) {
    let db;
    try { db = new DatabaseSync(dbPath, { readOnly: true }); return fn(db); }
    catch { return null; }
    finally { try { db?.close(); } catch { /* noop */ } }
  }
  let lastIndexResult = null;
  // stats() 会遍历全部文件并逐个 sha256（15k 文件实测 3.7s）。健康检查/控制台轮询每次都要它，
  // 这里缓存 30s：/v1/health 从 ~9s 降到毫秒级；索引跑完立即失效。
  async function stats() {
    const cached = STATS_CACHE.get(dataRoot);
    if (cached && Date.now() - cached.at < 30000) return cached.value;
    const scanned = await scanFiles();
    const current = withDb((db) => {
      const files = db.prepare("SELECT path,sha256,size_bytes,mtime FROM files WHERE status='active'").all();
      const emb = db.prepare("SELECT COUNT(*) AS n,MAX(indexed_at) AS last FROM embeddings WHERE vector_status='active'").get();
      const raw = db.prepare("SELECT COUNT(*) AS n FROM files WHERE status='active' AND path LIKE 'evidence/conversations/%'").get();
      const failed = db.prepare("SELECT COUNT(*) AS n FROM embeddings WHERE vector_status='failed'").get();
      return { indexedFiles: files.length, indexed: new Map(files.map((row) => [row.path, { sha256: row.sha256, size: row.size_bytes, mtime: row.mtime }])), activeEmbeddings: Number(emb?.n ?? 0), rawIndexedFiles: Number(raw?.n ?? 0), lastIndexedAt: emb?.last ?? null, failed: Number(failed?.n ?? 0) };
    }) ?? { indexedFiles: 0, indexed: new Map(), activeEmbeddings: 0, rawIndexedFiles: 0, lastIndexedAt: null, failed: 0 };
    // 2026-12-30：原来每个文件都 readFile+sha256（23k 文件 → 8-28s）。
    // 现在先比 size+mtime：都没变就不读；删除判断也从 O(n²) 改成 Set。
    let pendingChanges = 0;
    const seen = new Set(scanned.map((entry) => entry.rel));
    pendingChanges += scanned.reduce((n, entry) => n + (current.indexed.has(entry.rel) ? 0 : 1), 0);
    // 并发 stat（每个都 await 串行要 2-4s）；size+mtime 没变就不读文件。
    const candidates = scanned.filter((entry) => current.indexed.has(entry.rel));
    for (let i = 0; i < candidates.length; i += 128) {
      const chunk = candidates.slice(i, i + 128);
      const stats = await Promise.all(chunk.map((entry) => fs.stat(entry.path).catch(() => null)));
      for (let j = 0; j < chunk.length; j++) {
        const entry = chunk[j];
        const row = current.indexed.get(entry.rel);
        const st = stats[j];
        if (st && row.size !== undefined && row.size === st.size && row.mtime !== undefined && Math.abs(Number(row.mtime) - st.mtimeMs) < 1) continue;
        const digest = sha(await fs.readFile(entry.path, "utf8"));
        if (row.sha256 !== digest) pendingChanges += 1;
      }
    }
    pendingChanges += [...current.indexed.keys()].filter((filePath) => !seen.has(filePath)).length;
    const { indexed, ...summary } = current;
    const value = { ...summary, libraryFiles: scanned.length, pendingChanges, skippedSensitive: lastIndexResult?.skippedSensitive ?? 0, skippedSensitivePaths: lastIndexResult?.skippedSensitivePaths ?? [], lastIndexMs: lastIndexResult?.ms ?? null, path: dbPath };
    STATS_CACHE.set(dataRoot, { at: Date.now(), value });
    return value;
  }
  async function runIndex(options = {}) { lastIndexResult = await index(options); STATS_CACHE.delete(dataRoot); return lastIndexResult; }
  return { index: runIndex, stats, dbPath, dataRoot, embeddingConfig };
}
export async function indexMemoryRoot(options) { return createIndexStore(options).index(options); }
