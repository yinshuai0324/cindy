export function isBrowserHostClient(): boolean {
  return typeof window !== 'undefined' && window.electronAPI?.hostConnection?.client === 'browser';
}
