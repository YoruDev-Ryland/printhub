ALTER TABLE `jobs` ADD `timelapse` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `timelapse_status` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `timelapse_frames` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `timelapse_bytes` integer;--> statement-breakpoint
ALTER TABLE `printers` ADD `timelapse` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `queue_entries` ADD `timelapse` integer DEFAULT true NOT NULL;