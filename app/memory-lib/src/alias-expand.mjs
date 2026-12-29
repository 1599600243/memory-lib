/**
 * 项目别名 + 短名容错（2026-12-30）。
 *
 * 背景：用户问「我记得有个叫 GLPL 的项目」，记忆里写的是 GLPI；语义检索命不中。
 * 调研结论（docs/RESEARCH-2026-12-30-项目名检索与召回.md）：
 *   - 名字归一化应该沉淀在写入侧（Zep 的 canonical name + alias）；
 *   - 查询侧的模糊匹配只是兜底，且必须限定在「已知名字集合」里，宁可不扩也不要错连。
 *
 * 数据文件：<dataRoot>/aliases.json
 *   { "version": 1, "aliases": { "GLPI": ["GLPL", "glpi-ops"] } }
 *
 * 规则：
 *   1. query 里的 token 精确等于某个 alias（忽略大小写）→ 追加 canonical；
 *   2. token 长度 ≥4 且与某个 canonical 的编辑距离 ≤1，且候选唯一 → 追加 canonical；
 *   3. 只做追加，不改写原 query；命不中就原样返回。
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const CACHE_TTL_MS = 30_000;
const cache = new Map();

export function aliasesPath(dataRoot) {
  return path.join(dataRoot, "aliases.json");
}

export function loadAliases(dataRoot) {
  const file = aliasesPath(dataRoot);
  const hit = cache.get(file);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  let map = new Map();
  try {
    const st = statSync(file);
    if (hit && hit.mtimeMs === st.mtimeMs) {
      hit.at = Date.now();
      return hit.value;
    }
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const src = raw?.aliases && typeof raw.aliases === "object" ? raw.aliases : {};
    for (const [canonical, list] of Object.entries(src)) {
      if (!canonical) continue;
      if (!Array.isArray(list)) continue;
      for (const alias of list) {
        const a = String(alias ?? "").trim();
        if (a) map.set(a.toLowerCase(), String(canonical).trim());
      }
    }
    cache.set(file, { at: Date.now(), mtimeMs: st.mtimeMs, value: map });
    return map;
  } catch {
    cache.set(file, { at: Date.now(), mtimeMs: -1, value: map });
    return map;
  }
}

function editDistanceAtMostOne(a, b) {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (la > lb) i++;
    else if (lb > la) j++;
    else { i++; j++; }
  }
  if (i < la || j < lb) edits++;
  return edits <= 1;
}

/** 返回 { query: 追加后的 query, added: [canonical], why: [说明] }。 */
export function expandQuery(query, aliasMap) {
  const original = String(query ?? "").trim();
  if (!original || !aliasMap || aliasMap.size === 0) return { query: original, added: [], why: [] };
  const tokens = original.match(/[A-Za-z][A-Za-z0-9_.\-]{1,}/g) ?? [];
  const canonicals = [...new Set([...aliasMap.values()])];
  const added = [];
  const why = [];
  const push = (canonical, reason) => {
    if (!canonical) return;
    if (added.some((x) => x.toLowerCase() === canonical.toLowerCase())) return;
    added.push(canonical);
    why.push(reason);
  };
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (aliasMap.has(lower)) {
      push(aliasMap.get(lower), token + "→alias");
      continue;
    }
    if (canonicals.some((c) => c.toLowerCase() === lower)) continue; // 已经是规范名
    if (token.length < 4) continue;
    const matches = canonicals.filter((c) => editDistanceAtMostOne(lower, c.toLowerCase()));
    if (matches.length === 1) push(matches[0], token + "→fuzzy");
  }
  if (!added.length) return { query: original, added: [], why: [] };
  return { query: `${original} ${added.join(" ")}`, added, why };
}
