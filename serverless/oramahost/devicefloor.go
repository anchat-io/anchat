package oramahost

// DeviceSyncFloor — whether a device's account removed it.
//
// It used to answer a second question, where a device's view of forward-secret
// history begins (protocol): a message in a direct
// conversation or a private group is sealed to the devices that existed when it
// was sent, so history of those conversations was served from the device's
// registration on. The server holds no such conversation any more (the DMs
// left it, and migration 0212 took the private groups): what it holds is public
// groups, whose archive promises every device of a member its whole history,
// and a device's own floor is now its mailbox, which exists from its
// registration. The registration moment, the "now" for a device never seen and
// the event floor (`KeepForDevice`) are gone with what they served.
//
// WHAT STAYS IS THE REMOVED DEVICE. A device its account revoked has no
// credential left, so it kept syncing — a phone removed from its account went
// on learning every new conversation and who was in it. The
// read answers it from `revoked_devices` (migration 0065, written by
// `device-revoke` before anything else), and the caller refuses the device with
// the final DEVICE_REVOKED its sends already get. Every read that can serve
// history asks it: `sync-backfill`, `messages-history` and `sync-deltas`.
//
// NOT AN ACCESS CONTROL. The device id is the caller's to state, and any
// holder of the account's session can name any of its devices. It stops the
// phone that was removed, which has no other way to learn it was.
//
// `ok` is false only when the lookup itself failed; the caller must refuse
// rather than serve history on an error path. An install that has not
// provisioned yet ("" — no device id) has no device to have removed.
func DeviceSyncFloor(caller, deviceID string) (DeviceFloor, bool) {
	if deviceID == "" {
		return DeviceFloor{}, true
	}
	var rows []struct {
		Revoked int `json:"revoked"`
	}
	if !DBQueryInto(
		`SELECT EXISTS (SELECT 1 FROM revoked_devices
		                 WHERE user_id = ? AND device_id = ?) AS revoked`,
		[]interface{}{caller, deviceID}, &rows,
	) {
		return DeviceFloor{}, false
	}
	if len(rows) == 0 {
		return DeviceFloor{}, true
	}
	return DeviceFloor{Revoked: rows[0].Revoked != 0}, true
}

// DeviceFloor says whether the device's account removed it.
type DeviceFloor struct {
	Revoked bool
}
