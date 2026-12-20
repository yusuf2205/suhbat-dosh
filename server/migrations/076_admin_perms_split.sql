-- Rights that used to sit inside others are now ticked on their own: whoever had the old one keeps the new ones, so nobody loses anything.
UPDATE users SET admin_perms = json_insert(admin_perms, '$[#]', 'users_block')
  WHERE is_admin = 1 AND admin_perms LIKE '%"users_manage"%' AND admin_perms NOT LIKE '%"users_block"%';
UPDATE users SET admin_perms = json_insert(admin_perms, '$[#]', 'users_quota')
  WHERE is_admin = 1 AND admin_perms LIKE '%"users_manage"%' AND admin_perms NOT LIKE '%"users_quota"%';
UPDATE users SET admin_perms = json_insert(admin_perms, '$[#]', 'trash')
  WHERE is_admin = 1 AND admin_perms LIKE '%"chats_export"%' AND admin_perms NOT LIKE '%"trash"%';
