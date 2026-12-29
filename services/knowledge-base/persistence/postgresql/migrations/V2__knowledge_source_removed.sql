-- A removed source stops answering at once; what it said stays, with its versions, until the customer asks to erase.
ALTER TABLE ${flyway:defaultSchema}.source ADD COLUMN removed_at timestamp with time zone;
