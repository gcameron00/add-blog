-- Whether an image's own metadata says where it was taken (src/photo-location.js),
-- so the admin can warn before it is published. 1 = yes, 0 = no, NULL = not
-- checked: files uploaded before this column existed.
ALTER TABLE media ADD COLUMN has_location INTEGER;
