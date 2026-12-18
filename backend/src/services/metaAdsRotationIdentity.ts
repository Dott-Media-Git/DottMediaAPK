export function isExpectedInstagramAccount(actualId: string, expectedId: string): boolean {
  return /^\d+$/.test(actualId) && /^\d+$/.test(expectedId) && actualId === expectedId;
}
