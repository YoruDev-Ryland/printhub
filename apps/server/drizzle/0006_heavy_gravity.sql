CREATE TABLE `notification_marks` (
	`key` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `notification_prefs` (
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`scope` text NOT NULL,
	PRIMARY KEY(`user_id`, `kind`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `ntfy_settings` (
	`user_id` text PRIMARY KEY NOT NULL,
	`server` text NOT NULL,
	`topic` text NOT NULL,
	`token_enc` text,
	`enabled` integer DEFAULT true NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `printers` ADD `discord_shared` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `printers` ADD `discord_webhook_enc` text;