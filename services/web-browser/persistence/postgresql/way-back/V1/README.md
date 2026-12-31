# Back from V1

Start the image of the version before and run nothing. That version has no database: it does not read this schema, and
what is left in it harms nobody.

## To remove the data too

Only if the line is not coming back. Drop the whole schema of the service, `services_web_browser`, which takes its Flyway
history with it. Never drop only the tables: the history would still say that V1 ran, so a later start would not create
them again. It changes the production database, so it needs approval on that day.

## What is lost

With the data removed, the time of the machine that nobody has read yet from `GET /usage`.
