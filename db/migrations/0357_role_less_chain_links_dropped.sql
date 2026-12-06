-- @target: local
--
-- EVERY PUBLIC GROUP CHAIN LINK THIS DEVICE HOLDS IS OF THE ROLE-LESS SHAPE.
--
-- A public group's chain now records every member's role (`anchat-group-state-v5`),
-- and this build reads no other shape: a held link of the older one would be refused
-- by the parser on every read, before the group's deletion reached this device. The
-- groups that held such chains are deleted by their owner and created again; the
-- deletion reaches this device as `conversation.deleted`, or through the boot
-- reconcile, and erases the rest of the group as it always did.
--
-- Until then the group has no chain here, and nothing is signed or sent on it: a
-- signature needs a verified head (`extendGroupState` answers `no-chain`), and a
-- genesis is written only with a group's creation (`group-state.publish` refuses
-- one). Private groups keep their log in other tables and hold nothing here.

DELETE FROM group_state_links;
