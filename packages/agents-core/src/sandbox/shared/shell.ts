export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// Bound the transfer before base64 encoding. Preserve read failures through
// the POSIX pipeline by sending a non-base64 marker directly to stdout.
export function boundedFileCommand(path: string, maxBytes: number): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error('Invalid sandbox file read limit.');
  }
  const quoted = shellQuote(path);
  return `if [ -e ${quoted} ] && [ ! -f ${quoted} ]; then exit 67; fi; test -f ${quoted} || exit 1; exec 3>&1; { head -c ${maxBytes} < ${quoted} || printf '!' >&3; } | base64 --`;
}
