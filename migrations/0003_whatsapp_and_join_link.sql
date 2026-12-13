-- Messages to people who have WhatsApp open there; everyone else gets a text.
ALTER TABLE people ADD COLUMN has_whatsapp INTEGER NOT NULL DEFAULT 0;

-- Anyone with /j/<join_code> can add themselves as a member. NULL means the group link is off.
ALTER TABLE group_settings ADD COLUMN join_code TEXT;
