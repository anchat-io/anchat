-- @target: local
--
-- THE DEVICE LIST LAST SEEN ON A CONTACT'S SAFETY PAGE.
--
-- After the user verified a contact, a change of that contact's devices shows a "New device on
-- this contact" notice in their chat until the user confirms it on the safety page. Looking at
-- the page is not a confirmation, but the notice had nothing more to tell once the user had
-- seen the list: it stayed in the chat. `seen_rc_value` is the roster commitment of the device
-- list the page showed (the same value `rc_value` holds for the verified list). The notice
-- shows only while the current list differs from both; the verification itself never moves.
-- NULL: no list seen since this verification. It lives and goes with the verification row.

ALTER TABLE peer_verifications ADD COLUMN seen_rc_value TEXT;
