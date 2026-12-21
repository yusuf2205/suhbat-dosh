-- A scheduled message or reminder can repeat: every day, every working day, every week or every month (a tracker of tasks in Saved messages)
ALTER TABLE scheduled ADD COLUMN repeat TEXT;
