-- After 010, inside the same deployment transaction. No extra student or
-- application updates. FOR SHARE needs UPDATE on one constrained column.
GRANT SELECT (product_id,offer) ON regular27.products TO regular27_discord,regular27_cards;
GRANT UPDATE (lock_guard) ON regular27.products TO regular27_cards;
GRANT SELECT (section) ON regular27.registrations TO regular27_cards,regular27_notices;
