package oramahost

import "fmt"

// RevokedSeatsMax bounds how many seats one FreeRevokedSeats call frees. A
// device realistically holds one live seat (a person is in one Space at a time,
// and a Space is one call), so the cap only bounds a pathological case. Two
// budgets of an invocation set it, and the tighter one is time: a seat costs
// about 1.5-2.5 s (the Space and the group's members are read, the seat is
// freed and announced in one commit, then SettleRoom reads, kicks the session
// at the SFU and records it), and the roster writers that finish through
// FinishRoster are given between 10 s (roster-publish) and 20 s in all, of
// which seats may use half: the rest is for auth, verifying the link, the
// roster commit, the purge and the announcement. The other budget is the 100
// SFU calls an invocation gets, which a handful of kicks barely touches. A seat
// past the cap is counted as owed and acked ok; it is not retried by the
// writer, and space-reap (the floor, every minute) frees it. Seats freed
// before an invocation's deadline stay freed.
const RevokedSeatsMax = 2

// FreeRevokedSeats frees, in the same action that removes a device, the seats
// of userID that the removed devices hold in a live Space (at most
// RevokedSeatsMax), and lets each device's SFU session go (SettleRoom kicks
// that session alone, so the account's other device stays seated).
//
// Why it exists: a seat of a removed device was freed only by
// space-reap, once a minute, so a stolen or lost phone kept listening to a
// Space for up to a minute after its owner removed it. The roster writers
// finish through FinishRoster, which calls this after the revocation is
// recorded (HealRevocations) - the `revoked_devices` rows are what it reads -
// and space-join refuses a seat to a device recorded there, so a join racing
// the revoke cannot seat itself after this read.
//
// Why space-reap stays: this is a best effort on the commit's heels, not the
// record. A seat it could not free, or whose kick did not land, is counted in
// `owed` and left exactly as space-reap finds it (a held seat of a revoked
// device, or a freed seat with `released_at` NULL), so the next run frees and
// kicks it. The predicate is space-reap's own, scoped to one user.
//
// freed is the seats this call freed. owed is the seats still owing something
// after it: one it could not free (its Space or write failed), one it freed but
// whose kick did not land, and every seat past RevokedSeatsMax. A failure past
// the first read is logged and counted, never returned: the revocation is
// committed and must not look failed. The first read failing is an error,
// never "no seat to free" - FinishRoster reports it as `seats_unread` and goes
// on, space-reap being the floor.
//
// A seat taken before migration 0146 names no session, so SettleRoom kicks the
// whole person from the room, the account's staying device included (the
// admission it was given was the person's). That is SettleRoom's existing
// behaviour, live only for a Space that was running across the 0146 deploy;
// the staying device joins again.
func FreeRevokedSeats(userID string) (freed int, owed int, err error) {
	var seats []struct {
		SpaceID string `json:"space_id"`
		SeatKey string `json:"seat_key"`
	}
	if err := DBQueryV2(
		`SELECT p.space_id, p.seat_key
		 FROM space_participants p JOIN spaces s ON s.space_id = p.space_id
		 WHERE p.user_id = ? AND p.left_at IS NULL AND s.ended_at IS NULL
		   AND EXISTS (SELECT 1 FROM revoked_devices r
		               WHERE r.user_id = p.user_id AND r.device_id = p.device_id)
		 ORDER BY p.space_id, p.seat_key`,
		[]interface{}{userID}, &seats,
	); err != nil {
		return 0, 0, err
	}
	if len(seats) > RevokedSeatsMax {
		LogError(fmt.Sprintf("FreeRevokedSeats: %d seats of a removed device of %s, %d left to space-reap",
			len(seats), userID, len(seats)-RevokedSeatsMax))
		owed += len(seats) - RevokedSeatsMax
		seats = seats[:RevokedSeatsMax]
	}
	for _, seat := range seats {
		s, found, ok := LoadSpace(seat.SpaceID)
		if !ok {
			LogError("FreeRevokedSeats: could not read space " + seat.SpaceID + "; seat " + seat.SeatKey + " owed to space-reap")
			owed++
			continue
		}
		if !found {
			continue
		}
		applied, err := LeaveSeat(s, userID, seat.SeatKey, "REMOVED")
		if err != nil {
			LogError("FreeRevokedSeats: space " + seat.SpaceID + " seat " + seat.SeatKey + " not freed: " + err.Error())
			owed++
			continue
		}
		if !applied {
			continue
		}
		freed++
		if err := SettleRoom(s, userID); err != nil {
			LogError("FreeRevokedSeats: space " + seat.SpaceID + " seat " + seat.SeatKey + " freed, SFU release owed: " + err.Error())
			owed++
		}
	}
	return freed, owed, nil
}
