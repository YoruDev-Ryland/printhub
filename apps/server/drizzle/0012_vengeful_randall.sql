CREATE TABLE `temp_samples` (
	`printer_id` text NOT NULL,
	`t` integer NOT NULL,
	`data_json` text NOT NULL,
	PRIMARY KEY(`printer_id`, `t`),
	FOREIGN KEY (`printer_id`) REFERENCES `printers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
UPDATE `printers` SET `timelapse` = 1;
