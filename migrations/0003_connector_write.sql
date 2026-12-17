-- The Claude connector can now edit tasks and log LeetCode tries, not only read.
-- Connections approved before this were approved as read-only, so they end here and the
-- user presses Allow once more on a page that says what Claude can now do.
DELETE FROM oauth_codes;
DELETE FROM oauth_grants;
