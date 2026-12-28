-- Event rules are distinct from keyword rules. No subscriptions or active rules are created.
alter type public.automation_type add value if not exists 'story_mention';
alter type public.automation_type add value if not exists 'share_to_story';
alter type public.automation_type add value if not exists 'follow';
