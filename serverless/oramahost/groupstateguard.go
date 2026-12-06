package oramahost

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
)

// THE GATEWAY REFUSES A LINK NO MEMBER WOULD ACCEPT.
//
// A position on a group's chain is claimed once (`PRIMARY KEY (conversation_id,
// seq)`), and links are never removed. So whoever writes position N first
// decides what every later link must extend. A member running a modified client
// who writes junk there — a signature that does not verify, a link that does not
// extend the head, a member listed under someone else's key — leaves a chain no
// member can verify past N, and nobody can sign on after it: no admission is
// recorded again, no new device of any member can read the group, and nothing
// short of a new group repairs it. In a public group, anyone who asks to join
// can do this.
//
// So before a link is written, the gateway runs the checks every member runs
// when it reads the link (`verifyGroupStateChain`, src/data/crypto/v2/
// groupState.ts), and refuses what a member would refuse.
//
// THIS IS NOT TRUST. Members still verify every link themselves, against keys
// they confirmed; nothing on a device may skip a check because the
// gateway made it. A compromised gateway can write whatever it likes, and the
// members' own checks are what catch that. This guard only stops one
// member from destroying the group for the others — a liveness guard, not a
// source of truth.
//
// What it reads is what it already holds: the link is plain JSON the gateway
// stores, the previous link is in the same table, and the account keys are the
// ones it serves. Nothing new is stored, and the membership is not written into
// any column.
//
// The checks, in the order a member makes them:
//
//  1. The link is what it says it is: it parses, and it is for this group, at
//     this position, by the caller, at the time the request carries.
//  2. It extends the stored head: the link at seq-1 exists and its hash is the
//     link's prev hash (genesis: no link before it, and a zero prev hash).
//  3. Its author was a member of the state it extends (genesis: of its own).
//  4. No member is listed twice.
//  5. Every member is listed under their published account key. A published key
//     never changes (roster-publish refuses a different one; account-key succession is
//     not built) and is never deleted (a vanish keeps it), and every link was
//     checked against it when written — so this one equality is also the key
//     continuity a member checks over the whole chain.
//  6. The signature verifies against the author's key as the state it extends
//     records it (genesis: its own record) — the key a member checks it against.
//  7. Every state has one owner and known roles; a genesis names its author
//     alone, as the owner; and every later link makes one of the seven changes
//     the author's role in the state before allows (JudgePublicGroupChange,
//     the mirror of judgePublicGroupChange in groupState.ts). A stored link a
//     member refuses for its change claims the position as surely as a bad
//     signature does, so the guard is at least as strict as the rule.

// ChainLinkRefused is the code a refused link is answered with. Final: the same
// link is refused again however often it is sent, and an honest client never
// builds one.
const ChainLinkRefused = "CHAIN_LINK_REFUSED"

// Why a link was refused, named in `details.reason`. Each is a different
// finding, and a client or an operator reading one must be able to tell which.
const (
	// The blob or the signature does not parse.
	LinkRefusedUnreadable = "link_unreadable"
	// The blob names no cipher suite: a link of an older shape.
	LinkRefusedNoSuite = ReasonNoSuite
	// The blob names a suite this build does not know: a fact about the reader,
	// not about the link.
	LinkRefusedUnsupportedSuite = ReasonUnsupportedSuite
	// The blob names another group, position, author or time than the request.
	LinkRefusedNotThisRequest = "link_not_this_request"
	// No link holds seq-1: the link skips a position.
	LinkRefusedNotNext = "link_not_next"
	// The link at seq-1 does not parse: the stored chain is already unreadable,
	// and nothing can be built on it.
	LinkRefusedChainUnreadable = "chain_unreadable"
	// The prev hash is not the hash of the link at seq-1.
	LinkRefusedDoesNotExtend = "link_does_not_extend_head"
	// The author is not a member of the state the link extends.
	LinkRefusedAuthorNotMember = "author_not_a_member"
	// A member is listed twice.
	LinkRefusedDuplicateMember = "duplicate_member"
	// A member is listed without a published account key.
	LinkRefusedUnknownMember = "member_has_no_account_key"
	// A member is listed under a key that is not their published one.
	LinkRefusedKeyMismatch = "member_key_mismatch"
	// The signature does not verify.
	LinkRefusedBadSignature = "bad_signature"
	// The blob lists members without roles: a link of the role-less shape an
	// older build writes, named so the log says which build sent it.
	LinkRefusedWithoutRoles = "link_without_roles"
	// A state with no owner or more than one.
	LinkRefusedOwnerCount = "owner_count"
	// A genesis that is not its author alone, as the owner.
	LinkRefusedGenesisShape = "genesis_not_owner_alone"
	// A change the author's role in the state before does not allow.
	LinkRefusedChangeNotAllowed = "change_not_allowed"
)

const (
	// v5: every member carries a role and the link a succession proof (or none).
	// v4 is a private group's log, which the gateway never reads.
	labelGroupState     = "anchat-group-state-v5"
	labelGroupStateHash = "anchat-group-state-hash-v5"
	groupStateHashBytes = 32
	accountKeyBytes     = 32
	// An honest proof is one vanish statement and one roster link: a few KB.
	maxVanishProofBytes = 32 * 1024
)

// The roles a public group's chain records.
const (
	RoleOwner  = "OWNER"
	RoleAdmin  = "ADMIN"
	RoleMember = "MEMBER"
)

// GroupStateMember is one member as a link records them.
type GroupStateMember struct {
	UserID           string
	AccountPublicKey []byte
	Role             string
}

// GroupStateFields is a link's signed content (canonicalGroupStateLink).
type GroupStateFields struct {
	Suite          int64
	ConversationID string
	Seq            int64
	PrevStateHash  []byte
	Members        []GroupStateMember
	// The vanished owner's proof a succession carries; nil on every other link.
	Proof        []byte
	AuthorUserID string
	CreatedAt    string
}

var groupStateKeys = []string{
	"suite", "conversation_id", "seq", "prev_state_hash", "members", "proof", "author_user_id", "created_at",
}
var groupStateMemberKeys = []string{"user_id", "account_public_key", "role"}

// errLinkWithoutRoles is a blob of the role-less shape: no proof key, and
// members with no role.
var errLinkWithoutRoles = errors.New("parseGroupStateLink: a link without roles")

// ParseGroupStateFields reads a link blob (groupStateWire.ts). No stricter in
// what it means than the client, and stricter in what it admits — unknown keys,
// a key or hash of the wrong length — because an honest client never writes
// those, and a guard that accepts what a member refuses is no guard.
func ParseGroupStateFields(blob string) (GroupStateFields, error) {
	var out GroupStateFields
	w, isObject, err := exactObject(json.RawMessage(blob), "blob", groupStateKeys)
	if err != nil {
		return out, err
	}
	if !isObject {
		return out, errors.New("parseGroupStateLink: blob is not an object")
	}
	// The suite first, so an unknown or absent one is named as such whatever else
	// is wrong with the blob (`*SuiteError`).
	if out.Suite, err = jsonSuite(w["suite"], "group-state link"); err != nil {
		return out, err
	}
	rawProof, hasProof := w["proof"]
	if !hasProof {
		return out, errLinkWithoutRoles
	}
	if out.Proof, err = jsonProof(rawProof); err != nil {
		return out, err
	}
	var seq float64
	if len(w["seq"]) == 0 || json.Unmarshal(w["seq"], &seq) != nil ||
		seq != math.Trunc(seq) || seq < 0 || seq > maxSafeInteger {
		return out, errors.New("parseGroupStateLink: seq must be a non-negative integer")
	}
	out.Seq = int64(seq)
	if out.ConversationID, err = jsonString(w["conversation_id"], "conversation_id"); err != nil {
		return out, err
	}
	if out.PrevStateHash, err = jsonBytes(w["prev_state_hash"], "prev_state_hash", groupStateHashBytes); err != nil {
		return out, err
	}
	if !isJSONArray(w["members"]) {
		return out, errors.New("parseGroupStateLink: members must be an array")
	}
	members, err := exactArray(w["members"], "members", groupStateMemberKeys)
	if err != nil {
		return out, err
	}
	if len(members) == 0 {
		return out, errors.New("parseGroupStateLink: members must not be empty")
	}
	for _, m := range members {
		var gm GroupStateMember
		if gm.UserID, err = jsonString(m["user_id"], "members[].user_id"); err != nil {
			return out, err
		}
		if gm.AccountPublicKey, err = jsonBytes(m["account_public_key"], "members[].account_public_key", accountKeyBytes); err != nil {
			return out, err
		}
		rawRole, hasRole := m["role"]
		if !hasRole {
			return out, errLinkWithoutRoles
		}
		if gm.Role, err = jsonString(rawRole, "members[].role"); err != nil {
			return out, err
		}
		if !isPublicGroupRole(gm.Role) {
			return out, errors.New("parseGroupStateLink: members[].role is not a known role")
		}
		out.Members = append(out.Members, gm)
	}
	if out.AuthorUserID, err = jsonString(w["author_user_id"], "author_user_id"); err != nil {
		return out, err
	}
	if out.CreatedAt, err = jsonString(w["created_at"], "created_at"); err != nil {
		return out, err
	}
	return out, nil
}

func isPublicGroupRole(r string) bool {
	return r == RoleOwner || r == RoleAdmin || r == RoleMember
}

// jsonProof reads `proof`: null, or a non-empty base64 string no longer than
// an honest proof can be.
func jsonProof(raw json.RawMessage) ([]byte, error) {
	if strings.TrimSpace(string(raw)) == "null" {
		return nil, nil
	}
	v, err := jsonString(raw, "proof")
	if err != nil {
		return nil, err
	}
	b, err := base64.StdEncoding.Strict().DecodeString(v)
	if err != nil || len(b) == 0 || len(b) > maxVanishProofBytes {
		return nil, errors.New("parseGroupStateLink: proof must be null or base64 of a bounded size")
	}
	return b, nil
}

// CanonicalGroupStateLink is the byte string a link's author signs
// (canonical.ts canonicalGroupStateLink): members sorted by user id, as
// JavaScript compares strings — by UTF-16 code unit, which is not always the
// order of UTF-8 bytes.
func CanonicalGroupStateLink(f GroupStateFields) []byte {
	members := append([]GroupStateMember(nil), f.Members...)
	sort.SliceStable(members, func(i, j int) bool {
		return lessUTF16(members[i].UserID, members[j].UserID)
	})
	fields := []interface{}{labelGroupState, f.Suite, f.ConversationID, f.Seq, f.PrevStateHash, len(members)}
	for _, m := range members {
		fields = append(fields, m.UserID, m.AccountPublicKey, m.Role)
	}
	// The flag frames a proof's absence apart from an empty proof.
	proofFlag := "0"
	if f.Proof != nil {
		proofFlag = "1"
	}
	fields = append(fields, proofFlag, append([]byte{}, f.Proof...))
	fields = append(fields, f.AuthorUserID, f.CreatedAt)
	return CanonicalBytes(fields...)
}

// GroupStateHash is the hash a link's successor names (groupStateHash).
func GroupStateHash(f GroupStateFields) []byte {
	return sha256Sum(append([]byte(labelGroupStateHash), CanonicalGroupStateLink(f)...))
}

func lessUTF16(a, b string) bool {
	ua, ub := utf16.Encode([]rune(a)), utf16.Encode([]rune(b))
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

// GroupStateCandidate is a link as a request carries it: who sends it, for
// which group, and the fields beside the blob.
type GroupStateCandidate struct {
	ConversationID string
	CallerUserID   string
	Seq            int64
	LinkBlob       string
	AuthorSig      string
	CreatedAt      string
}

// ReadGroupStateCandidate is check 1: the link parses and is the one the
// request is about. Returns the fields, the signature, and "" — or the reason.
func ReadGroupStateCandidate(c GroupStateCandidate) (GroupStateFields, []byte, string) {
	f, err := ParseGroupStateFields(c.LinkBlob)
	if err != nil {
		if se := AsSuiteError(err); se != nil {
			return f, nil, se.Reason
		}
		if errors.Is(err, errLinkWithoutRoles) {
			return f, nil, LinkRefusedWithoutRoles
		}
		return f, nil, LinkRefusedUnreadable
	}
	sig, ok := DecodeB64(c.AuthorSig, ed25519SignatureBytes)
	if !ok {
		return f, nil, LinkRefusedUnreadable
	}
	if f.ConversationID != c.ConversationID || f.Seq != c.Seq ||
		f.AuthorUserID != c.CallerUserID || f.CreatedAt != c.CreatedAt {
		return f, nil, LinkRefusedNotThisRequest
	}
	return f, sig, ""
}

// VanishProofHolds answers whether `proof` shows that `userID`'s account
// vanished. The guard's is the server's own record of the vanish (VanishProofCheck).
type VanishProofHolds func(proof []byte, userID string) bool

// JudgeGroupStateLink is checks 2-7, on what the gateway holds: the link before
// (nil for genesis), the published key of every member the link lists (a
// member absent from the map has none), and the vanish record a succession is
// held to. Returns "" when a member would accept the link, or the reason none
// would.
func JudgeGroupStateLink(link GroupStateFields, sig []byte, prev *GroupStateFields, published map[string][]byte, vanished VanishProofHolds) string {
	if reason := judgeGroupStateKeys(link, sig, prev, published); reason != "" {
		return reason
	}
	// 7. The shape every state has, and the change the author may make.
	if reason := groupStateShape(link); reason != "" {
		return reason
	}
	if prev != nil && JudgePublicGroupChange(prev.Members, link, vanished) == "" {
		return LinkRefusedChangeNotAllowed
	}
	return ""
}

// groupStateShape is groupStateLinkShape (groupState.ts) less what check 4
// already refused: one owner, known roles, and a genesis that is its author
// alone, as the owner, with no proof.
func groupStateShape(link GroupStateFields) string {
	owners := 0
	for _, m := range link.Members {
		if !isPublicGroupRole(m.Role) {
			return LinkRefusedOwnerCount
		}
		if m.Role == RoleOwner {
			owners++
		}
	}
	if owners != 1 {
		return LinkRefusedOwnerCount
	}
	if link.Seq == 0 && (len(link.Members) != 1 || link.Members[0].Role != RoleOwner || link.Proof != nil) {
		return LinkRefusedGenesisShape
	}
	return ""
}

// The seven changes JudgePublicGroupChange names.
const (
	ChangeRekey      = "rekey"
	ChangeAdd        = "add"
	ChangeLeave      = "leave"
	ChangeRemoval    = "removal"
	ChangeRoleChange = "role-change"
	ChangeHandOver   = "hand-over"
	ChangeSuccession = "succession"
)

// JudgePublicGroupChange is judgePublicGroupChange (groupState.ts), rule for
// rule: which of the seven changes `link` makes to the state `prev`, or "" when
// it is none of them. Assumes the author is a member of `prev` (check 3).
func JudgePublicGroupChange(prev []GroupStateMember, link GroupStateFields, vanished VanishProofHolds) string {
	before := make(map[string]GroupStateMember, len(prev))
	var owner *GroupStateMember
	for i, m := range prev {
		before[m.UserID] = m
		if m.Role == RoleOwner {
			owner = &prev[i]
		}
	}
	after := make(map[string]GroupStateMember, len(link.Members))
	var added, moved []GroupStateMember
	for _, m := range link.Members {
		after[m.UserID] = m
		was, ok := before[m.UserID]
		if !ok {
			added = append(added, m)
		} else if was.Role != m.Role {
			moved = append(moved, m)
		}
	}
	var dropped []GroupStateMember
	for _, m := range prev {
		if _, ok := after[m.UserID]; !ok {
			dropped = append(dropped, m)
		}
	}
	author, isMember := before[link.AuthorUserID]
	if !isMember || owner == nil {
		return ""
	}
	return publicGroupChangeOf(author, *owner, before, added, dropped, moved, link, vanished)
}

func publicGroupChangeOf(author, owner GroupStateMember, before map[string]GroupStateMember,
	added, dropped, moved []GroupStateMember, link GroupStateFields, vanished VanishProofHolds) string {
	manages := author.Role == RoleOwner || author.Role == RoleAdmin
	proofless := link.Proof == nil
	switch {
	case len(added) == 0 && len(dropped) == 0 && len(moved) == 0:
		if proofless {
			return ChangeRekey
		}
		return ""
	case len(added) > 0:
		if !proofless || len(dropped) != 0 || len(moved) != 0 || !manages {
			return ""
		}
		for _, m := range added {
			if m.Role != RoleMember {
				return ""
			}
		}
		return ChangeAdd
	case len(moved) == 0:
		return departureChange(author, owner, manages, proofless, dropped)
	case len(dropped) == 0:
		if !proofless || author.Role != RoleOwner {
			return ""
		}
		for _, m := range moved {
			was := before[m.UserID].Role
			if !(was == RoleMember && m.Role == RoleAdmin) && !(was == RoleAdmin && m.Role == RoleMember) {
				return ""
			}
		}
		return ChangeRoleChange
	}
	return ownerChange(author, owner, before, dropped, moved, link, vanished)
}

// departureChange: members dropped, nobody added, no role moved — a leave or a removal.
func departureChange(author, owner GroupStateMember, manages, proofless bool, dropped []GroupStateMember) string {
	if !proofless {
		return ""
	}
	droppedOwner, droppedAdmin, droppedAuthor := false, false, false
	for _, m := range dropped {
		droppedOwner = droppedOwner || m.UserID == owner.UserID
		droppedAdmin = droppedAdmin || m.Role == RoleAdmin
		droppedAuthor = droppedAuthor || m.UserID == author.UserID
	}
	if droppedAuthor {
		if len(dropped) == 1 && author.Role != RoleOwner {
			return ChangeLeave
		}
		return ""
	}
	if droppedOwner || !manages || (droppedAdmin && author.Role != RoleOwner) {
		return ""
	}
	return ChangeRemoval
}

// ownerChange: the old owner dropped and exactly one admin crowned — by the
// owner's own hand-over, or by the admin itself on the owner's vanish.
func ownerChange(author, owner GroupStateMember, before map[string]GroupStateMember,
	dropped, moved []GroupStateMember, link GroupStateFields, vanished VanishProofHolds) string {
	if len(dropped) != 1 || dropped[0].UserID != owner.UserID || len(moved) != 1 {
		return ""
	}
	crowned := moved[0]
	if before[crowned.UserID].Role != RoleAdmin || crowned.Role != RoleOwner {
		return ""
	}
	if author.Role == RoleOwner {
		if link.Proof == nil {
			return ChangeHandOver
		}
		return ""
	}
	if author.Role != RoleAdmin || crowned.UserID != author.UserID || link.Proof == nil {
		return ""
	}
	if vanished == nil || !vanished(link.Proof, owner.UserID) {
		return ""
	}
	return ChangeSuccession
}

// judgeGroupStateKeys is checks 2-6: position, standing, one entry per member,
// published keys, the signature.
func judgeGroupStateKeys(link GroupStateFields, sig []byte, prev *GroupStateFields, published map[string][]byte) string {
	// 2. Position and linkage.
	if link.Seq == 0 {
		if prev != nil || !BytesEqual(link.PrevStateHash, make([]byte, groupStateHashBytes)) {
			return LinkRefusedDoesNotExtend
		}
	} else {
		if prev == nil {
			return LinkRefusedNotNext
		}
		if prev.Seq != link.Seq-1 || !BytesEqual(link.PrevStateHash, GroupStateHash(*prev)) {
			return LinkRefusedDoesNotExtend
		}
	}
	// 3. Authorised by the state before (genesis: by its own).
	recordedIn := link
	if prev != nil {
		recordedIn = *prev
	}
	var authorKey []byte
	for _, m := range recordedIn.Members {
		if m.UserID == link.AuthorUserID {
			authorKey = m.AccountPublicKey
			break
		}
	}
	if authorKey == nil {
		return LinkRefusedAuthorNotMember
	}
	// 4. One entry per member.
	seen := make(map[string]bool, len(link.Members))
	for _, m := range link.Members {
		if seen[m.UserID] {
			return LinkRefusedDuplicateMember
		}
		seen[m.UserID] = true
	}
	// 5. Every member under their published key.
	for _, m := range link.Members {
		key, ok := published[m.UserID]
		if !ok {
			return LinkRefusedUnknownMember
		}
		if !BytesEqual(key, m.AccountPublicKey) {
			return LinkRefusedKeyMismatch
		}
	}
	// 6. The signature, against the key the chain records for the author.
	if !VerifyEd25519Strict(sig, CanonicalGroupStateLink(link), authorKey) {
		return LinkRefusedBadSignature
	}
	return ""
}

// GroupStateGuardReads is the one read batch the guard makes: the link at
// seq-1 (none for genesis — the read then asks for a position that cannot
// exist) and the published keys of the members the link lists.
func GroupStateGuardReads(conversationID string, seq int64, memberIDs []string) []DBOp {
	marks := make([]string, len(memberIDs))
	args := make([]interface{}, len(memberIDs))
	for i, id := range memberIDs {
		marks[i] = "?"
		args[i] = id
	}
	return []DBOp{
		Query(`SELECT seq, link_blob FROM group_state_links WHERE conversation_id = ? AND seq = ?`,
			conversationID, seq-1),
		Query(`SELECT user_id, account_public_key FROM account_identities WHERE user_id IN (`+
			strings.Join(marks, ", ")+`)`, args...),
	}
}

// GuardGroupStateLink runs every check on a link about to be written, and
// answers the request itself when the link is refused (CHAIN_LINK_REFUSED, the
// reason in details) or when what it needs could not be read (STORAGE_ERROR,
// retryable). proceed=true: write it.
//
// A link whose position another link already holds is NOT this guard's to
// answer: its link at seq-1 is the same, so an honest link that lost a race
// passes here and meets the position check — and the client signs it again on
// the head that won. Callers check the position before or after, as they do
// today.
func GuardGroupStateLink(c GroupStateCandidate) bool {
	_, proceed := GuardGroupStateLinkChange(c)
	return proceed
}

// GuardGroupStateLinkChange is GuardGroupStateLink that also says what the
// link changes in the membership of the state before it (GroupStateChange), for
// a writer that holds the change to who may make it (MembershipChangeStands).
func GuardGroupStateLinkChange(c GroupStateCandidate) (GroupStateChange, bool) {
	link, sig, reason := ReadGroupStateCandidate(c)
	if reason != "" {
		refuseLink(c, reason)
		return GroupStateChange{}, false
	}
	ids := make([]string, 0, len(link.Members))
	for _, m := range link.Members {
		ids = append(ids, m.UserID)
	}
	var prevRows []struct {
		Seq      int64  `json:"seq"`
		LinkBlob string `json:"link_blob"`
	}
	var keyRows []struct {
		UserID           string `json:"user_id"`
		AccountPublicKey string `json:"account_public_key"`
	}
	if err := DBQueryBatchInto(GroupStateGuardReads(c.ConversationID, c.Seq, ids),
		[]interface{}{&prevRows, &keyRows}); err != nil {
		LogError("group-state guard: chain or keys of " + c.ConversationID + " unread: " + err.Error())
		AckError("STORAGE_ERROR", "could not read the group state chain", true)
		return GroupStateChange{}, false
	}
	var prev *GroupStateFields
	if len(prevRows) > 0 {
		p, err := ParseGroupStateFields(prevRows[0].LinkBlob)
		if err != nil || p.Seq != prevRows[0].Seq {
			refuseLink(c, LinkRefusedChainUnreadable)
			return GroupStateChange{}, false
		}
		prev = &p
	}
	published := make(map[string][]byte, len(keyRows))
	for _, r := range keyRows {
		key, err := base64.StdEncoding.DecodeString(r.AccountPublicKey)
		if err != nil {
			// A published key the gateway cannot read is its own fault, never
			// the caller's: refused as unreadable storage, retryable, and loud.
			LogError("group-state guard: published key of " + r.UserID + " is not base64")
			AckError("STORAGE_ERROR", "a published account key is unreadable", true)
			return GroupStateChange{}, false
		}
		published[r.UserID] = key
	}
	vanished, ok := vanishRecordFor(link, prev)
	if !ok {
		AckError("STORAGE_ERROR", "could not read the vanish a succession names", true)
		return GroupStateChange{}, false
	}
	if reason := JudgeGroupStateLink(link, sig, prev, published, vanished); reason != "" {
		refuseLink(c, reason)
		return GroupStateChange{}, false
	}
	return GroupStateChangeOf(link, prev), true
}

// vanishRecordFor is the vanish record a link carrying a proof is judged
// against: the owner's of the state it extends. Read only for such a link — a
// proofless one, the only kind an honest client writes but once, reads
// nothing. nil when there is nothing to judge (the rules then refuse any
// proof). ok=false when the read failed.
func vanishRecordFor(link GroupStateFields, prev *GroupStateFields) (VanishProofHolds, bool) {
	if link.Proof == nil || prev == nil {
		return nil, true
	}
	for _, m := range prev.Members {
		if m.Role != RoleOwner {
			continue
		}
		record, ok := ReadVanishRecord(m.UserID)
		if !ok {
			return nil, false
		}
		return record.Holds, true
	}
	return nil, true
}

func refuseLink(c GroupStateCandidate, reason string) {
	// Loud: an honest client never builds a refused link, so each one is either
	// a modified client or a bug on one side — worth seeing either way. Who sent
	// it is not written down: the reason and the position are what diagnose it,
	// and a per-user record of refusals is not the gateway's to keep.
	LogError("group-state guard: refused a link for " + c.ConversationID +
		" at seq " + strconv.FormatInt(c.Seq, 10) + ": " + reason)
	AckErrorWithDetails(ChainLinkRefused, "the group's chain cannot take this link", false,
		map[string]interface{}{"reason": reason})
}
