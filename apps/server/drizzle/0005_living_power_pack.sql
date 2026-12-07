CREATE TABLE `queue_approvals` (
	`entry_id` text NOT NULL,
	`printer_id` text NOT NULL,
	`user_id` text,
	`accepted_warnings_json` text DEFAULT '[]' NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`entry_id`, `printer_id`),
	FOREIGN KEY (`entry_id`) REFERENCES `queue_entries`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`printer_id`) REFERENCES `printers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `queue_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`file_id` text NOT NULL,
	`user_id` text NOT NULL,
	`printer_id` text,
	`plate` integer NOT NULL,
	`mapping_json` text,
	`bed_leveling` integer NOT NULL,
	`accepted_warnings_json` text DEFAULT '[]' NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`job_id` text,
	`position` real NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`printer_id`) REFERENCES `printers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `queue_entries_status_position` ON `queue_entries` (`status`,`position`);--> statement-breakpoint
ALTER TABLE `printers` ADD `require_approval` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `printers` ADD `bed_confirmed_at` integer;--> statement-breakpoint
ALTER TABLE `printers` ADD `bed_used_at` integer;