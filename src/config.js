export function syncConfig() {
  const value =
    typeof __LEDGER_SYNC_CONFIG__ === "undefined"
      ? null
      : __LEDGER_SYNC_CONFIG__;
  if (
    !value ||
    typeof value.url !== "string" ||
    typeof value.anonKey !== "string" ||
    !value.url ||
    !value.anonKey
  ) {
    return null;
  }
  return { url: value.url, anonKey: value.anonKey };
}
