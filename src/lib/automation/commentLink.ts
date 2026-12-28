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

export const PUBLIC_REPLIES = [
  "Just sent you a DM! Check your inbox 📩",
  "Check your DMs! 💌",
  "I’ve sent you a private message! 😊",
  "Just sent it! Check your message requests too 📬",
  "A message is waiting in your inbox 💌",
  "I just messaged you! 📩",
  "Sent you a private message! 😊",
  "Check your inbox for my DM ❤️",
  "Thanks for commenting! I sent you a DM 📬",
  "I just sent you a message 💛",
  "You’ve got a DM from me! 💌",
  "Take a peek at your inbox! 📩",
] as const;

export function replyOptions(value = '') {
  return [...new Set(value.split('\n').map(s=>s.trim()).filter(Boolean))];
}

export function validPublicReply(text: string) {
  return text.length <= 120 && !!text.trim() &&
    /^[\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d !?,’'։՜՛՞՝]+$/u.test(text);
}

type Reply = {type:string; content:string; buttonLink?:string; cardTitle?:string;
  cardButtons?:{title:string;link:string}[]};

export function commentFlowError(enabled?:boolean, opening?:string, button?:string|null,
  follow?:boolean, responses?:Reply[]) {
  if (!responses || enabled == null || follow == null) return 'Complete the Auto DM settings.';
  const reveal = enabled && !!button?.trim();
  if (enabled && !opening?.trim()) return 'Enter your opening message.';
  if (follow && !reveal) return 'Require follow needs an opening message and a reveal button.';
  if (!enabled && (responses.length !== 1 || responses[0]?.type !== 'text'))
    return 'Send one text response directly or use an opening message and button for cards and sequences.';
  if (enabled && !reveal && responses.length) return 'Add a reveal button for follow-up responses.';
  if (reveal && !responses.length) return 'Add a text or card response for the reveal button.';
  if (button && button.length > 20) return 'Use a button title of up to 20 characters.';
  for (const r of responses) {
    if (r.type === 'text') {
      if (!r.content.trim() && !r.buttonLink?.trim()) return 'Enter text or a button link.';
      if (r.buttonLink && !validCommentLink(r.buttonLink)) return 'Enter a valid HTTPS button link.';
    } else if (r.type !== 'card' || !r.cardTitle?.trim() ||
        r.cardButtons?.some(b=>!b.title.trim() || !validCommentLink(b.link))) {
      return 'Add a card title and complete each button with a title and HTTPS link.';
    }
  }
  return null;
}
