export function isThreadsExplicitlyDisconnected(accounts?: { threads?: unknown } | null) {
  return accounts?.threads === null;
}

export function threadsConnectionStatus(
  accounts: { threads?: { accessToken?: string; accountId?: string } | null },
  runtimeConnected: boolean,
) {
  return !isThreadsExplicitlyDisconnected(accounts) &&
    (Boolean(accounts.threads?.accessToken && accounts.threads?.accountId) || runtimeConnected);
}
