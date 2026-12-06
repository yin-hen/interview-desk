/**
 * 题库与离线文档各自的启用开关。
 *
 * 旧配置只有一个总开关 `knowledge.enabled`（同时管题库与 RAG）。
 * 它为 false 时视为两者都停用；一旦重新保存配置，config.mjs 会把它迁移成
 * `qaEnabled` / `ragEnabled` 两个独立开关。
 */
export function resolveKnowledgeToggles(kb = {}) {
  const legacyOff = kb?.enabled === false;
  return {
    qaEnabled: kb?.qaEnabled !== false && !legacyOff,
    ragEnabled: kb?.ragEnabled !== false && !legacyOff,
  };
}
