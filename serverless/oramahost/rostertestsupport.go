//go:build !wasip1

package oramahost

// Building real, correctly signed roster chains for tests — the Go twin of
// tests/helpers/rosterChain.ts, with the same seeds, so a chain built here is
// byte-for-byte the chain the TS helpers build (rosterchain_test.go checks it
// against the shared vectors). A test that passes on these links passes on the
// bytes a device actually publishes, never on a hand-assembled imitation.

import (
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/mlkem"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
)

// FakeAccount — an account's identity key and recovery key, from fixed seeds.
type FakeAccount struct {
	UserID   string
	Identity ed25519.PrivateKey
	Recovery ed25519.PrivateKey
}

// FakeDevice — one device: its credential and its I_dev signing key.
type FakeDevice struct {
	DeviceID   string
	Credential DeviceCredential
	Key        ed25519.PrivateKey
	// The delivery key's public halves, what Credential.DeliveryKeysHash
	// commits to; `testDevice`'s `delivery`. Renewed moves to the next generation.
	DeliveryX25519Pub []byte
	DeliveryMlkemPub  []byte
	deliverySeed      byte
	deliveryGen       byte
}

// fakeDeliveryKeys mirrors `testDeliveryKeys` (tests/helpers/rosterChain.ts):
// the delivery key a test device holds at `gen`, a real pair from secrets filled
// with seed+3+16·gen (X25519) and seed+4+16·gen (the ML-KEM-768 seed, d‖z).
func fakeDeliveryKeys(seedByte, gen byte) ([]byte, []byte) {
	x, err := ecdh.X25519().NewPrivateKey(fill(32, seedByte+3+16*gen))
	if err != nil {
		panic(err)
	}
	m, err := mlkem.NewDecapsulationKey768(fill(64, seedByte+4+16*gen))
	if err != nil {
		panic(err)
	}
	return x.PublicKey().Bytes(), m.EncapsulationKey().Bytes()
}

func seed(b byte) []byte {
	s := make([]byte, 32)
	for i := range s {
		s[i] = b
	}
	return s
}

func fill(n int, b byte) []byte {
	out := make([]byte, n)
	for i := range out {
		out[i] = b
	}
	return out
}

// NewFakeAccount mirrors `testAccount` (tests/helpers/rosterChain.ts).
func NewFakeAccount(userID string, seedByte byte) FakeAccount {
	return FakeAccount{
		UserID:   userID,
		Identity: ed25519.NewKeyFromSeed(seed(seedByte)),
		Recovery: ed25519.NewKeyFromSeed(seed(seedByte ^ 0xaa)),
	}
}

// AccountPublicKey is I_acct's public half.
func (a FakeAccount) AccountPublicKey() []byte {
	return []byte(a.Identity.Public().(ed25519.PublicKey))
}

// RecoveryPublicKey is R_pub.
func (a FakeAccount) RecoveryPublicKey() []byte {
	return []byte(a.Recovery.Public().(ed25519.PublicKey))
}

// NewFakeDevice mirrors `testDevice`.
func NewFakeDevice(a FakeAccount, deviceID string, seedByte byte) FakeDevice {
	key := ed25519.NewKeyFromSeed(seed(seedByte))
	dx, dm := fakeDeliveryKeys(seedByte, 0)
	return FakeDevice{
		DeviceID:          deviceID,
		Key:               key,
		DeliveryX25519Pub: dx,
		DeliveryMlkemPub:  dm,
		deliverySeed:      seedByte,
		Credential: DeviceCredential{
			Suite:            SuiteCurrent,
			UserID:           a.UserID,
			DeviceID:         deviceID,
			Ed25519Pub:       []byte(key.Public().(ed25519.PublicKey)),
			X25519Pub:        fill(32, seedByte+1),
			MlkemPub:         fill(1184, seedByte+2),
			DeliveryKeysHash: DeliveryKeysHash(SuiteCurrent, dx, dm),
			CreatedAt:        FakeDeviceCreated,
			ExpiresAt:        FakeDeviceExpires,
		},
	}
}

// The default times, as tests/helpers/rosterChain.ts has them.
const (
	FakeDeviceCreated = "2026-09-25T10:00:00.000Z"
	// FakeDeviceCreated + 90 days.
	FakeDeviceExpires = "2026-12-24T10:00:00.000Z"
	// When a helper's links are signed, by default.
	FakeIssued = "2026-09-25T12:00:00.000Z"
	// The database clock roster tests run at (Host.ClockMs): a day after the
	// fixtures were signed, long before any of them lapses — and fixed, so the
	// tests do not start failing the day those dates pass.
	FakeNow = "2026-09-26T00:00:00.000Z"
)

// FakeNowMs is FakeNow in milliseconds, for Host.ClockMs.
func FakeNowMs() int64 {
	ms, err := ParseStrictTime(FakeNow)
	if err != nil {
		panic(err)
	}
	return ms
}

// EntryOf is the roster entry for a credential (rosterEntryFor).
func EntryOf(c DeviceCredential) RosterEntry {
	return RosterEntry{DeviceID: c.DeviceID, CredHash: CredentialHash(c), CredExpiresAt: c.ExpiresAt, KeysHash: DeviceKeysHash(c)}
}

// Renewed mirrors `renewed`: the same three keys, a new delivery key (rule 4
// as amended), created at issuedAt, 90 days on.
func (d FakeDevice) Renewed(issuedAt string) FakeDevice {
	ms, err := ParseStrictTime(issuedAt)
	if err != nil {
		panic(err)
	}
	d.deliveryGen++
	d.DeliveryX25519Pub, d.DeliveryMlkemPub = fakeDeliveryKeys(d.deliverySeed, d.deliveryGen)
	d.Credential.DeliveryKeysHash = DeliveryKeysHash(d.Credential.Suite, d.DeliveryX25519Pub, d.DeliveryMlkemPub)
	d.Credential.CreatedAt = issuedAt
	d.Credential.ExpiresAt = FormatStrictTime(ms + CredentialTTLMs)
	return d
}

// Signed is the device's credential with I_acct's signature over it.
func (d FakeDevice) Signed(a FakeAccount) SignedDeviceCredential {
	return SignedDeviceCredential{
		DeviceCredential: d.Credential,
		AccountSig:       ed25519.Sign(a.Identity, CanonicalDeviceCredential(d.Credential)),
	}
}

// DeliveryKeysJSON is the delivery key as a request carries it beside the
// credential: the two JSON fields, each led by a comma.
func (d FakeDevice) DeliveryKeysJSON() string {
	b64 := base64.StdEncoding.EncodeToString
	return `,"delivery_x25519_pub":"` + b64(d.DeliveryX25519Pub) + `","delivery_mlkem_pub":"` + b64(d.DeliveryMlkemPub) + `"`
}

// WireCredential is the base64 wire form a join request or recovery carries.
func (d FakeDevice) WireCredential(a FakeAccount) string {
	return base64.StdEncoding.EncodeToString(EncodeCredential(d.Signed(a)))
}

// Sign is I_dev over canonicalBytes(fields).
func (d FakeDevice) Sign(fields ...interface{}) string {
	return base64.StdEncoding.EncodeToString(ed25519.Sign(d.Key, CanonicalBytes(fields...)))
}

// FakeExpires mirrors `EXPIRES`.
const FakeExpires = "2026-10-25T00:00:00.000Z"

// SignLink co-signs and account-signs a link, as `signRoster` does.
func SignLink(a FakeAccount, l RosterLink, cosigner ed25519.PrivateKey) RosterLink {
	l.Cosig = ed25519.Sign(cosigner, CosignedBytes(l))
	l.AccountSig = ed25519.Sign(a.Identity, AccountSignedBytes(l, l.Cosig))
	return l
}

// BuildGenesis mirrors `genesis`.
func BuildGenesis(a FakeAccount, first FakeDevice) RosterLink {
	return SignLink(a, RosterLink{
		Suite:           SuiteCurrent,
		UserID:          a.UserID,
		RosterVersion:   1,
		PrevRosterHash:  GenesisPrevHash,
		RecoveryPub:     a.RecoveryPublicKey(),
		IssuedAt:        FakeIssued,
		PrimaryDeviceID: first.DeviceID,
		Authorization:   RosterAuthorization{Kind: AuthGenesis, DeviceID: first.DeviceID, Credential: first.Credential},
		Devices:         []RosterEntry{EntryOf(first.Credential)},
		ExpiresAt:       FakeExpires,
	}, first.Key)
}

// FleetChain is an account whose roster lists n ACTIVE devices (n >= 1): its
// genesis, and one link by the first device adding the others. The devices are
// `fleet-01`, `fleet-02`, ... (the first is the primary and signs); returned
// with the links, oldest first. The device-limit tests of every writer build the
// roster one short of the limit, at it, and at it with one revoked from it.
func FleetChain(a FakeAccount, n int) ([]RosterLink, []FakeDevice) {
	devices := make([]FakeDevice, n)
	for i := range devices {
		devices[i] = NewFakeDevice(a, fmt.Sprintf("fleet-%02d", i+1), byte(0x40+i))
	}
	links := []RosterLink{BuildGenesis(a, devices[0])}
	if n > 1 {
		links = append(links, BuildNext(a, links[0], NextLink{Add: devices[1:], By: &devices[0]}))
	}
	return links, devices
}

// NextLink mirrors `NextLink`: who is added, removed, cleared, and who signs.
type NextLink struct {
	Add    []FakeDevice
	Remove []string
	Clear  []string
	// Profile is what each removal of this link commits to; nil: "none" for a
	// device's link, "unverified" for a recovery's.
	Profile *ProfileAtRemoval
	// By co-signs; nil means the recovery key.
	By *FakeDevice
	// Renew is By's own credential renewed by this link (`renewed`).
	Renew *FakeDevice
	// IssuedAt defaults to the previous link's.
	IssuedAt  string
	ExpiresAt string
	// Primary overrides the primary the rule requires.
	Primary string
}

// BuildNext mirrors `next`.
func BuildNext(a FakeAccount, prev RosterLink, n NextLink) RosterLink {
	removed := map[string]bool{}
	for _, id := range n.Remove {
		removed[id] = true
	}
	cleared := map[string]bool{}
	for _, id := range n.Clear {
		cleared[id] = true
	}
	issued := n.IssuedAt
	if issued == "" {
		issued = prev.IssuedAt
	}
	var devices []RosterEntry
	for _, d := range prev.Devices {
		if removed[d.DeviceID] {
			continue
		}
		if n.Renew != nil && d.DeviceID == n.Renew.DeviceID {
			devices = append(devices, EntryOf(n.Renew.Credential))
			continue
		}
		devices = append(devices, d)
	}
	for _, d := range n.Add {
		devices = append(devices, EntryOf(d.Credential))
	}
	var revoked []RevokedEntry
	for _, r := range prev.Revoked {
		if !cleared[r.DeviceID] {
			revoked = append(revoked, r)
		}
	}
	for _, id := range n.Remove {
		pr := n.Profile
		if pr == nil {
			pr = &ProfileAtRemoval{State: ProfileNone}
			if n.By == nil {
				pr = &ProfileAtRemoval{State: ProfileUnverified}
			}
		}
		revoked = append(revoked, RevokedEntry{DeviceID: id, RevokedAt: issued, ProfileAtRemoval: *pr})
	}
	expires := n.ExpiresAt
	if expires == "" {
		expires = FakeExpires
		if n.IssuedAt != "" {
			ms, _ := ParseStrictTime(issued)
			expires = FormatStrictTime(ms + RosterTTLMs)
		}
	}
	listed := map[string]bool{}
	for _, d := range devices {
		listed[d.DeviceID] = true
	}
	primary := n.Primary
	if primary == "" {
		switch {
		case n.By == nil && len(n.Add) > 0:
			primary = n.Add[0].DeviceID
		case n.By == nil, listed[prev.PrimaryDeviceID]:
			primary = prev.PrimaryDeviceID
		case n.By.DeviceID == prev.PrimaryDeviceID:
			primary = PrimarySuccessor(devices)
		default:
			primary = n.By.DeviceID
		}
	}
	link := RosterLink{
		Suite:           prev.Suite,
		UserID:          a.UserID,
		RosterVersion:   prev.RosterVersion + 1,
		PrevRosterHash:  RosterLinkHash(prev),
		RecoveryPub:     prev.RecoveryPub,
		IssuedAt:        issued,
		PrimaryDeviceID: primary,
		Devices:         devices,
		Revoked:         revoked,
		ExpiresAt:       expires,
	}
	if n.Renew != nil {
		renewed := n.Renew.Credential
		link.RenewedCredential = &renewed
	}
	signer := a.Recovery
	if n.By == nil {
		link.Authorization = RosterAuthorization{Kind: AuthRecovery}
	} else {
		link.Authorization = RosterAuthorization{Kind: AuthDevice, DeviceID: n.By.DeviceID, Credential: n.By.Credential}
		signer = n.By.Key
	}
	return SignLink(a, link, signer)
}

// SerializeRosterBlob mirrors `serializeRosterBlob`: the same keys in the same
// order, so the JSON itself matches what the client writes.
func SerializeRosterBlob(l RosterLink) string {
	type wcred struct {
		Suite      int64  `json:"suite"`
		UserID     string `json:"user_id"`
		DeviceID   string `json:"device_id"`
		Ed25519Pub string `json:"ed25519_pub"`
		X25519Pub  string `json:"x25519_pub"`
		MlkemPub   string `json:"mlkem_pub"`
		// The delivery-key commitment, as serializeRosterBlob writes it.
		DeliveryKeysHash string `json:"delivery_keys_hash"`
		CreatedAt        string `json:"created_at"`
		ExpiresAt        string `json:"expires_at"`
	}
	type wauth struct {
		Kind       string `json:"kind"`
		DeviceID   string `json:"device_id,omitempty"`
		Credential *wcred `json:"credential,omitempty"`
	}
	type wdev struct {
		DeviceID      string `json:"device_id"`
		CredHash      string `json:"cred_hash"`
		CredExpiresAt string `json:"cred_expires_at"`
		KeysHash      string `json:"keys_hash"`
	}
	type wrev struct {
		DeviceID  string                 `json:"device_id"`
		RevokedAt string                 `json:"revoked_at"`
		Profile   map[string]interface{} `json:"profile_at_removal"`
	}
	b64 := base64.StdEncoding.EncodeToString
	auth := wauth{Kind: l.Authorization.Kind}
	if l.Authorization.Kind != AuthRecovery {
		c := l.Authorization.Credential
		auth.DeviceID = l.Authorization.DeviceID
		auth.Credential = &wcred{c.Suite, c.UserID, c.DeviceID, b64(c.Ed25519Pub), b64(c.X25519Pub), b64(c.MlkemPub), b64(c.DeliveryKeysHash), c.CreatedAt, c.ExpiresAt}
	}
	devices := make([]wdev, 0, len(l.Devices))
	for _, d := range l.Devices {
		devices = append(devices, wdev{d.DeviceID, b64(d.CredHash), d.CredExpiresAt, b64(d.KeysHash)})
	}
	var renewed *wcred
	if c := l.RenewedCredential; c != nil {
		renewed = &wcred{c.Suite, c.UserID, c.DeviceID, b64(c.Ed25519Pub), b64(c.X25519Pub), b64(c.MlkemPub), b64(c.DeliveryKeysHash), c.CreatedAt, c.ExpiresAt}
	}
	revoked := make([]wrev, 0, len(l.Revoked))
	for _, r := range l.Revoked {
		revoked = append(revoked, wrev{r.DeviceID, r.RevokedAt, ProfileAtRemovalWire(r.ProfileAtRemoval)})
	}
	out, err := json.Marshal(struct {
		Format            string `json:"format"`
		Suite             int64  `json:"suite"`
		UserID            string `json:"user_id"`
		RosterVersion     int64  `json:"roster_version"`
		PrevRosterHash    string `json:"prev_roster_hash"`
		RecoveryPub       string `json:"recovery_pub"`
		IssuedAt          string `json:"issued_at"`
		PrimaryDeviceID   string `json:"primary_device_id"`
		Authorization     wauth  `json:"authorization"`
		RenewedCredential *wcred `json:"renewed_credential"`
		Devices           []wdev `json:"devices"`
		Revoked           []wrev `json:"revoked"`
		ExpiresAt         string `json:"expires_at"`
	}{"v6", l.Suite, l.UserID, l.RosterVersion, b64(l.PrevRosterHash), b64(l.RecoveryPub), l.IssuedAt, l.PrimaryDeviceID,
		auth, renewed, devices, revoked, l.ExpiresAt})
	if err != nil {
		panic(err)
	}
	return string(out)
}

// LinkWire is a link as it travels: blob and the two signatures, base64.
type LinkWire struct {
	Version    int64
	Blob       string
	AccountSig string
	Cosig      string
}

// Wire renders a link for a request payload or a scripted database row.
func Wire(l RosterLink) LinkWire {
	return LinkWire{
		Version:    l.RosterVersion,
		Blob:       SerializeRosterBlob(l),
		AccountSig: base64.StdEncoding.EncodeToString(l.AccountSig),
		Cosig:      base64.StdEncoding.EncodeToString(l.Cosig),
	}
}

// RequestFields renders the roster fields of a request body (without braces),
// e.g. `"roster_version":2,"roster_blob":"…","account_sig":"…","cosig":"…"`.
func (w LinkWire) RequestFields() string {
	blob, _ := json.Marshal(w.Blob)
	return fmt.Sprintf(`"roster_version":%d,"roster_blob":%s,"account_sig":%q,"cosig":%q`,
		w.Version, blob, w.AccountSig, w.Cosig)
}

// HeadBatch scripts the answer to LoadStoredChain's one read batch: the
// stored links (oldest first) and the pinned account key, with every
// revocation those links made already recorded (`revoked_devices`) — the
// state a writer that finished its purges leaves. No links and a nil key is
// an account that has published nothing.
func HeadBatch(accountPublicKey []byte, links ...RosterLink) string {
	recorded := map[string]bool{}
	var ids []string
	for _, l := range links {
		for _, r := range l.Revoked {
			if !recorded[r.DeviceID] {
				recorded[r.DeviceID] = true
				ids = append(ids, r.DeviceID)
			}
		}
	}
	return HeadBatchRecorded(accountPublicKey, ids, links...)
}

// HeadBatchRecorded is HeadBatch with the `revoked_devices` ids stated: fewer
// than the links revoked is a purge an earlier writer did not finish.
func HeadBatchRecorded(accountPublicKey []byte, recorded []string, links ...RosterLink) string {
	rows := make([]map[string]interface{}, 0, len(links))
	for _, l := range links {
		w := Wire(l)
		rows = append(rows, map[string]interface{}{
			"roster_version": w.Version,
			"roster_blob":    w.Blob,
			"account_sig":    w.AccountSig,
			"cosig":          w.Cosig,
		})
	}
	anchor := []map[string]interface{}{}
	if accountPublicKey != nil {
		anchor = append(anchor, map[string]interface{}{
			"account_public_key": base64.StdEncoding.EncodeToString(accountPublicKey),
			"succession_version": 1,
		})
	}
	recordedRows := make([]map[string]interface{}, 0, len(recorded))
	for _, id := range recorded {
		recordedRows = append(recordedRows, map[string]interface{}{"device_id": id})
	}
	return BatchOf(rows, anchor, recordedRows)
}

// BatchOf renders a db_query_batch answer, one result per read, in order.
func BatchOf(results ...interface{}) string {
	parts := make([]string, 0, len(results))
	for _, r := range results {
		rows, err := json.Marshal(r)
		if err != nil {
			panic(err)
		}
		parts = append(parts, `{"rows":`+string(rows)+`}`)
	}
	return `{"results":[` + strings.Join(parts, ",") + `]}`
}

// TxCommitted is a db_transaction answer: committed, with one result per op
// (rows_affected 1 each), which is what a test that only asserts what was
// written needs.
func TxCommitted(ops int) string {
	parts := make([]string, 0, ops)
	for i := 0; i < ops; i++ {
		parts = append(parts, `{"kind":"exec","rows_affected":1}`)
	}
	return `{"committed":true,"results":[` + strings.Join(parts, ",") + `]}`
}

// B64 is standard base64, for scripting values.
func B64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

// Wrote reports whether the function wrote anything: a single statement, or
// a batch holding at least one exec. Read batches (db_query_batch) are
// recorded beside transactions and hold only queries, so they do not count.
func Wrote() bool {
	if len(Host.Executes) > 0 {
		return true
	}
	for _, raw := range Host.TxOps {
		if strings.Contains(raw, `"kind":"exec"`) {
			return true
		}
	}
	return false
}

// ProfileAtRemovalWire is the commitment as the wire carries it.
func ProfileAtRemovalWire(p ProfileAtRemoval) map[string]interface{} {
	if p.State != ProfileVerified {
		return map[string]interface{}{"state": p.State}
	}
	return map[string]interface{}{"state": p.State, "epoch": p.Epoch, "version": p.Version,
		"digest": base64.StdEncoding.EncodeToString(p.Digest)}
}
