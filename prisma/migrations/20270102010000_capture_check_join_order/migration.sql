-- These deferred checks join about ten tables by key in the order in which they are written.
-- Searching for another order cost up to 0.3 seconds for every stored page, far more than the check itself.
ALTER FUNCTION check_importer_required_html_program_body() SET join_collapse_limit = 1;
ALTER FUNCTION check_importer_archive_program_body() SET join_collapse_limit = 1;
ALTER FUNCTION check_importer_program_pages() SET join_collapse_limit = 1;
