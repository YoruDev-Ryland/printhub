CREATE TABLE `maintenance_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`printer_id` text NOT NULL,
	`name` text NOT NULL,
	`unit` text NOT NULL,
	`every` integer NOT NULL,
	`last_done_at` integer NOT NULL,
	`last_done_by` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`printer_id`) REFERENCES `printers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`last_done_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `maintenance_tasks_printer` ON `maintenance_tasks` (`printer_id`);