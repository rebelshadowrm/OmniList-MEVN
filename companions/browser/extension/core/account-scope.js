export const accountKey = account => account.origin + '|' + account.userId;
export const visibleToAccount = (row, key) => !row.account || row.account.key === key;
