ALTER TABLE `jobs` ADD `source` text DEFAULT 'printhub' NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `progress_pct` real;--> statement-breakpoint
ALTER TABLE `jobs` ADD `filament_json` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `used_g` real;--> statement-breakpoint
ALTER TABLE `jobs` ADD `cost` real;--> statement-breakpoint
ALTER TABLE `jobs` ADD `cost_partial` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `currency` text;--> statement-breakpoint
CREATE INDEX `jobs_ended` ON `jobs` (`ended_at`);--> statement-breakpoint
ALTER TABLE `printers` ADD `filament_prices_json` text;