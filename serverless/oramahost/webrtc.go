package oramahost

import (
	"encoding/json"
	"fmt"
)

// The SFU's own gate (0.3.8): with the namespace's
// `require_admission` on, a user joins a WebRTC room only while a function of
// the namespace has admitted them, the namespace's kick closes their
// connection and revokes the admission, and its mutes stop the SFU forwarding
// their audio, or their video — against a modified client too. A seat is a
// device's, and so is its admission: the session's `did`. A room is a Space
// (`space_id`); a user is the account (`users.user_id`, the `account_id`
// claim the SFU names participants by, chg-945).
//
// Each call is counted against the invocation's budget (at most 100), and a
// refusal or a failure is said by the gateway's log; here it is false, or an
// error, never a silent success.

// MaxWebRTCAdmissionSeconds is the longest admission the gateway grants
// (webrtc.MaxAdmissionTTL, 24 h): a longer Space is admitted again by its
// next space.join.
const MaxWebRTCAdmissionSeconds = int64(24 * 60 * 60)

// WebRTCAdmission is the gateway's answer to an admission. Its mutes are the
// ones the gateway echoes from the request (both always
// stated); they are not a second reading of what was recorded.
type WebRTCAdmission struct {
	Room       string `json:"room"`
	UserID     string `json:"user_id"`
	DeviceID   string `json:"device_id"`
	ExpiresAt  int64  `json:"expires_at"`
	Muted      bool   `json:"muted"`
	VideoMuted bool   `json:"video_muted"`
}

// WebRTCAdmitWithMutes admits userID to room for ttlSeconds (1 .. 24 h), from
// deviceID — any device of theirs when "" — and states their audio and video
// mutes in the same call (0.3.12): the admission and both
// mutes are written in one transaction, and the join ticket carries them, so a
// device seated muted has nothing forwarded from its first packet, with no
// webrtc_mute call after. Admitting again extends it, lifts a revocation and
// sets the mutes again; they are the USER's in the room — every admission of
// theirs there takes them.
//
// There is no admission without stating the mutes: the plain webrtc_admit
// leaves a mute as it was, which for a first admission is none, and a device
// admitted that way is heard until a second call mutes it. A refusal or a
// failure is an error; calling again is safe.
//
// asked is whether the host was ASKED, which is whether the admission may be
// recorded. A 0 from the host usually means nothing was recorded, but not
// always: the gateway writes its answer to the guest after the commit, and a
// guest that cannot take the write is answered 0 with the admission standing.
// So asked is true for the host's 0 as well as for an answer that cannot be
// read, and the caller that returns an error takes the admission back (a kick
// is harmless when nothing was admitted). It is false only for a ttl this call
// refuses before asking.
func WebRTCAdmitWithMutes(room, userID, deviceID string, ttlSeconds int64, muted, videoMuted bool) (a WebRTCAdmission, asked bool, err error) {
	if ttlSeconds < 1 || ttlSeconds > MaxWebRTCAdmissionSeconds {
		return a, false, fmt.Errorf("webrtc_admit_with_mutes: ttl %d s outside 1 .. %d", ttlSeconds, MaxWebRTCAdmissionSeconds)
	}
	raw := readGuestBuffer(rawWebRTCAdmitWithMutes(
		strPtr(room), uint32(len(room)),
		strPtr(userID), uint32(len(userID)),
		strPtr(deviceID), uint32(len(deviceID)),
		ttlSeconds, hostFlag(muted), hostFlag(videoMuted),
	))
	if raw == "" {
		return a, true, fmt.Errorf("webrtc_admit_with_mutes: no answer for room %s (see the gateway log)", room)
	}
	// The gateway answered, so the admission and the mutes are recorded; it
	// echoes the mutes it was given, so the answer is not checked against
	// them. An answer that cannot be read is an error with the device in.
	if err := json.Unmarshal([]byte(raw), &a); err != nil {
		return a, true, fmt.Errorf("webrtc_admit_with_mutes: malformed admission: %w", err)
	}
	return a, true, nil
}

// hostFlag is a bool as the host functions take it: 1 or 0.
func hostFlag(on bool) uint32 {
	if on {
		return 1
	}
	return 0
}

// WebRTCKick revokes every admission of userID to room — every device of
// theirs — and closes their connections.
func WebRTCKick(room, userID string) bool {
	return rawWebRTCKick(strPtr(room), uint32(len(room)), strPtr(userID), uint32(len(userID))) == 1
}

// WebRTCKickDevice revokes the admission of one device of userID to room —
// the session's `did` — and closes that device's
// connections only. A device kicked stays out even where the person holds an
// every-device admission from before; a newer admission lets it back.
func WebRTCKickDevice(room, userID, deviceID string) bool {
	if deviceID == "" {
		// The host refuses an empty device; WebRTCKick is the person's.
		return false
	}
	return rawWebRTCKickDevice(strPtr(room), uint32(len(room)), strPtr(userID), uint32(len(userID)),
		strPtr(deviceID), uint32(len(deviceID))) == 1
}

// WebRTCMuteVideo stops (muted) or resumes the SFU forwarding every video
// track of userID in room — camera and screen — apart from their audio. It holds across their admissions until set again.
func WebRTCMuteVideo(room, userID string, muted bool) bool {
	return rawWebRTCMuteVideo(strPtr(room), uint32(len(room)), strPtr(userID), uint32(len(userID)), hostFlag(muted)) == 1
}

// WebRTCMute stops (muted) or resumes the SFU forwarding userID's audio in
// room. It holds across their admissions until set again.
func WebRTCMute(room, userID string, muted bool) bool {
	return rawWebRTCMute(strPtr(room), uint32(len(room)), strPtr(userID), uint32(len(userID)), hostFlag(muted)) == 1
}
