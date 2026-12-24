-- A step group of the project that runs before the scenario, in the same page. Null: the scenario starts on its own.
ALTER TABLE scenarios ADD COLUMN start_group text;
