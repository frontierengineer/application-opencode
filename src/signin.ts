// What `opencode auth list` prints, a section of the sign-ins it keeps and one
// of the keys in the environment, each a row of a provider's name and, dimmed,
// how it signs in, closed by a count. Null when it is not that.
export function providersListed(printed: string): string[] | null {
  const lines = printed.split('\n');
  const names: string[] = [];
  let counted = 0;
  let closed = false;
  for (const line of lines) {
    const row = /^●\s+(.*?)\s*\u001b\[90m/.exec(line);
    if (row?.[1]) names.push(row[1]);
    const count = /^└\s+(\d+) (?:credentials?|environment variables?)/.exec(line);
    if (count) {
      closed = true;
      counted += Number(count[1]);
    }
  }
  return closed && counted === names.length ? [...new Set(names)] : null;
}
