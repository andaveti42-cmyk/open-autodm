export const AUTOMATION_TYPES = [
    {
        id: "comment-dm",
        name: "Comment to DM",
        description: "Auto-DM people who comment on your posts or reels.",
        iconType: "message",
        available: true,
        bg: "from-[#F97316]/20 to-[#fc9c54]/10",
        border: "group-hover:border-[#F97316]/50",
        iconColor: "text-[#F97316]"
    },
    {
        id: "dm-reply",
        name: "DM Auto Reply",
        description: "Instantly reply to specific keywords in your DMs.",
        iconType: "send",
        available: true,
        bg: "from-blue-500/20 to-indigo-500/10",
        border: "group-hover:border-blue-500/50",
        iconColor: "text-blue-500"
    },
    {
        id: "story-reply",
        name: "Story Reply",
        description: "Send an automated response when someone replies to your story.",
        iconType: "image",
        available: true,
        bg: "from-green-500/20 to-emerald-500/10",
        border: "group-hover:border-green-500/50",
        iconColor: "text-green-500"
    },
    {
        id: "story-mention",
        name: "Story Mention",
        description: "Respond when someone mentions your account in their Story.",
        iconType: "at-sign", available: true,
        bg: "from-pink-500/20 to-rose-500/10", border: "group-hover:border-pink-500/50", iconColor: "text-pink-500"
    },
    {
        id: "share-to-story", name: "Share to DM",
        description: "Draft a private reply for someone who shares your post or reel to their Story.",
        iconType: "send", available: true,
        bg: "from-violet-500/20 to-purple-500/10", border: "group-hover:border-violet-500/50", iconColor: "text-violet-500"
    },
    {
        id: "follow", name: "Follow to DM",
        description: "Draft a welcome message for new followers.",
        iconType: "at-sign", available: true,
        bg: "from-cyan-500/20 to-teal-500/10", border: "group-hover:border-cyan-500/50", iconColor: "text-cyan-500"
    }
];

export const EVENT_TITLES: Record<string,string> = {
    "story-mention": "When someone mentions you in a Story",
    "share-to-story": "When someone shares your post or reel to their Story",
    follow: "When someone follows your account",
};
