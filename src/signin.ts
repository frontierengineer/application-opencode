export interface ListedSignIn {
  name: string;
  // A key, in OpenCode's own file or in the environment, is billed per
  // token; a subscription is signed in to.
  how: 'key' | 'subscription' | 'other';
}

// What `opencode auth list` prints, a section of the sign-ins it keeps and one
// of the keys in the environment, each a row of a provider's name and, dimmed,
// how it signs in, closed by a count. Null when it is not that.
export function signInsListed(printed: string): ListedSignIn[] | null {
  const lines = printed.split('\n');
  const listed: ListedSignIn[] = [];
  let environment = false;
  let counted = 0;
  let closed = false;
  for (const line of lines) {
    if (/^┌\s+Environment/.test(line)) environment = true;
    const row = /^●\s+(.*?)\s*\u001b\[90m(\S*)/.exec(line);
    if (row?.[1]) listed.push({ name: row[1], how: environment || row[2] === 'api' ? 'key' : row[2] === 'oauth' ? 'subscription' : 'other' });
    const count = /^└\s+(\d+) (?:credentials?|environment variables?)/.exec(line);
    if (count) {
      closed = true;
      counted += Number(count[1]);
    }
  }
  if (!closed || counted !== listed.length) return null;
  return listed.filter((signIn, at) => listed.findIndex((other) => other.name === signIn.name) === at);
}

export function providersListed(printed: string): string[] | null {
  return signInsListed(printed)?.map((signIn) => signIn.name) ?? null;
}
