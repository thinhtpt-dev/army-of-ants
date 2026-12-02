/** Progress logging for the KB module. Always stderr so stdout stays machine-readable (JSON reports, search hits). */
export function kbLog(message: string): void {
  process.stderr.write(`[aoa kb] ${message}\n`);
}
