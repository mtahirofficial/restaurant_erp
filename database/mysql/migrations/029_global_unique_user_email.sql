-- Enforce one organization per user via globally unique email address.
-- Additive migration: fails safely with ER_DUP_ENTRY if duplicate emails exist
-- rather than silently merging, deleting, or reassigning existing users.
ALTER TABLE users
  ADD UNIQUE KEY uq_users_email (email);
