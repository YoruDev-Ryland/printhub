CREATE TABLE `filament_meters` (
	`printer_id` text PRIMARY KEY NOT NULL,
	`file_name` text NOT NULL,
	`used_g` real NOT NULL,
	FOREIGN KEY (`printer_id`) REFERENCES `printers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `spools` (
	`printer_id` text NOT NULL,
	`slot_id` text NOT NULL,
	`material` text,
	`color_hex` text,
	`brand` text,
	`capacity_g` real NOT NULL,
	`remaining_g` real NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`printer_id`, `slot_id`),
	FOREIGN KEY (`printer_id`) REFERENCES `printers`(`id`) ON UPDATE no action ON DELETE cascade
);
