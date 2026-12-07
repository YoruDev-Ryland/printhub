CREATE TABLE `agents` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`key_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer,
	`last_version` text,
	`last_platform` text,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agents_key_hash_unique` ON `agents` (`key_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `agents_name_active_unique` ON `agents` (`name`) WHERE "agents"."revoked_at" IS NULL;--> statement-breakpoint
ALTER TABLE `printers` ADD `agent_id` text REFERENCES agents(id);