-- Why a worker does not run, for example because its container may not make sandboxes. Shown on the Monitor page.
ALTER TABLE workers ADD COLUMN problem text;
