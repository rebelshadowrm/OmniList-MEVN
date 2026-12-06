export const accountKey = account => account.origin + '|' + account.userId;
export const visibleToAccount = (row, key) => !row.account || row.account.key === key;
export function privateRulesForAccount(config,key) {
  const rules = config?.rules ?? [];
  return [...rules.filter(rule => key && rule.owner === key),...rules.filter(rule => !rule.owner)];
}
