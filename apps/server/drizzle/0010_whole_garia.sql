CREATE TABLE `hotend_samples` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`printer_id` text NOT NULL,
	`serial` text NOT NULL,
	`at` integer NOT NULL,
	`seen_at` integer NOT NULL,
	`runtime_s` integer,
	`mounted_on` integer,
	`type_code` text,
	`diameter_mm` real,
	`filament_id` text,
	`color_hex` text,
	`raw_json` text NOT NULL,
	FOREIGN KEY (`printer_id`) REFERENCES `printers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `hotend_samples_printer_serial` ON `hotend_samples` (`printer_id`,`serial`,`id`);