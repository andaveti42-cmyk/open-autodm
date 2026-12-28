// Dedicated marker keeps legacy wildcard drafts inert.
export const COMMENT_LINK = '*ANY_LINK*';

export function isCommentLink(words?: string[] | null) {
  return words?.length === 1 && words[0] === COMMENT_LINK;
}

export function validCommentLink(value?: string) {
  if (!value || value.length > 1000 || !/^https:\/\/[^\s]+$/i.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && !value.includes('{');
  } catch { return false; }
}
