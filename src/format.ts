const KB = 1024;
const MB = 1024 * 1024;

/** Binary units, like Unity's build report and Windows Explorer. */
export function bytes(n: number): string {
  const abs = Math.abs(n);
  if (abs >= MB) return `${(n / MB).toFixed(abs >= 100 * MB ? 0 : 1)} MB`;
  if (abs >= KB) return `${Math.round(n / KB)} KB`;
  return `${Math.round(n)} B`;
}

export function signedBytes(n: number): string {
  if (n === 0) return '±0';
  return (n > 0 ? '+' : '−') + bytes(Math.abs(n));
}

export function percent(part: number, whole: number): string {
  if (whole <= 0) return '0%';
  const p = (part / whole) * 100;
  return p >= 10 || p === 0 ? `${Math.round(p)}%` : `${p.toFixed(1)}%`;
}

export function time(ms: number): string {
  if (!ms) return 'unknown time';
  const d = new Date(ms);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const clock = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return sameDay ? `today ${clock}` : `${d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })} ${clock}`;
}

export const MEGABYTE = MB;
