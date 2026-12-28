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

export function validPublicReply(text: string) {
  return text.length <= 120 && !!text.trim() &&
    /^[\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d !?,։՜՛՞՝]+$/u.test(text);
}
