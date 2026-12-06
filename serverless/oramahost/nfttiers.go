package oramahost

import (
	"encoding/json"
	"io"
	"strings"
)

// THE NFT COLLECTIONS THAT GRANT A TIER.
//
// Which collections grant Premium or VIP is the namespace's secret
// NFT_TIER_COLLECTIONS, never code: the operator adds or removes one by editing
// the secret in their vault and running `pnpm secrets:sync`, with no
// deploy. Its value is a JSON array:
//
//	[{"collection":"<base58 32-byte address>","tier":"PREMIUM"|"VIP"}, …]
//
// read strictly: an array (never null), each element an object with exactly
// the members `collection` and `tier`, each once; the collection the canonical
// base58 spelling of 32 bytes; the tier PREMIUM or VIP; no collection twice.
// An EMPTY array is valid and means no NFT grants a tier. A secret that is
// absent and one that is malformed are two facts, each refused by its own
// name (NAMESPACE_MISCONFIGURED, retryable: the call waits for the owner).
//
// The readers are nft-reconcile (the account's own call) and nft-tier-sweep
// (the daily re-read of every holder), which read the account's sign-in wallet
// on the chain and write the tier they find with its proof time (nftgrant.go);
// the client never learns the list (it reads its tier from sync).

// NftTierCollectionsSecret names the secret. GetSecret below is called with the
// literal (secrets:sync finds the secrets a function reads by that literal).
const NftTierCollectionsSecret = "NFT_TIER_COLLECTIONS"

// The reasons of a NAMESPACE_MISCONFIGURED call that needs the list.
const (
	ReasonNftTierCollectionsMissing   = "nft_tier_collections_missing"
	ReasonNftTierCollectionsMalformed = "nft_tier_collections_malformed"
)

// NftTierCollection is one collection and the tier it grants.
type NftTierCollection struct {
	Collection string
	Tier       string // "PREMIUM" | "VIP"
}

// nftTierCollectionsMaxBytes bounds the secret's text: far above any list the
// owner keeps (each entry is ~80 bytes), it keeps a mistaken paste cheap to refuse.
const nftTierCollectionsMaxBytes = 64 * 1024

// NftTierCollections reads the namespace's list. reason is "" when it is set and
// well formed (an empty list included), else one of the two reasons above.
func NftTierCollections() ([]NftTierCollection, string) {
	raw := GetSecret("NFT_TIER_COLLECTIONS")
	if raw == "" {
		return nil, ReasonNftTierCollectionsMissing
	}
	list, ok := ParseNftTierCollections(raw)
	if !ok {
		return nil, ReasonNftTierCollectionsMalformed
	}
	return list, ""
}

// AckNftTierCollectionsRefusal answers a call that needs the list and has none
// fit to use. Retryable: the outbox sends it again once the owner set it.
func AckNftTierCollectionsRefusal(reason string) {
	AckReason("NAMESPACE_MISCONFIGURED", reason, true, nil)
}

// ParseNftTierCollections reads the secret's value strictly (see above). It
// walks the JSON tokens itself: encoding/json's struct decoding matches keys
// case-insensitively and lets the last of a duplicate win, and a list that says
// one thing to a reader and another to this one is not a list.
func ParseNftTierCollections(raw string) ([]NftTierCollection, bool) {
	if len(raw) > nftTierCollectionsMaxBytes {
		return nil, false
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	if !expectDelim(dec, '[') {
		return nil, false
	}
	out := []NftTierCollection{}
	seen := map[string]bool{}
	for dec.More() {
		entry, ok := readNftTierEntry(dec)
		if !ok || seen[entry.Collection] {
			return nil, false
		}
		seen[entry.Collection] = true
		out = append(out, entry)
	}
	if !expectDelim(dec, ']') {
		return nil, false
	}
	// Nothing after the array.
	if _, err := dec.Token(); err != io.EOF {
		return nil, false
	}
	return out, true
}

func expectDelim(dec *json.Decoder, want json.Delim) bool {
	tok, err := dec.Token()
	if err != nil {
		return false
	}
	d, ok := tok.(json.Delim)
	return ok && d == want
}

func readNftTierEntry(dec *json.Decoder) (NftTierCollection, bool) {
	var e NftTierCollection
	if !expectDelim(dec, '{') {
		return e, false
	}
	var haveCollection, haveTier bool
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return e, false
		}
		key, ok := keyTok.(string)
		if !ok {
			return e, false
		}
		valTok, err := dec.Token()
		if err != nil {
			return e, false
		}
		val, ok := valTok.(string)
		if !ok {
			return e, false
		}
		switch key {
		case "collection":
			if haveCollection {
				return e, false
			}
			canon, ok := CanonicalSolanaKey(val)
			if !ok || canon != val {
				return e, false
			}
			e.Collection, haveCollection = val, true
		case "tier":
			if haveTier || (val != "PREMIUM" && val != "VIP") {
				return e, false
			}
			e.Tier, haveTier = val, true
		default:
			return e, false
		}
	}
	if !expectDelim(dec, '}') || !haveCollection || !haveTier {
		return e, false
	}
	return e, true
}

// NftTierCode is the code nft-reconcile stores in users.preferences
// (`nft_collection_type`) for a tier: "100" VIP, "700" PREMIUM, "" for none.
// The codes predate the secret (they once named the two original collections);
// they now name the TIER the account's collection grants, and nftTier reads
// them back. Kept so no stored row needs rewriting.
func NftTierCode(tier string) string {
	switch tier {
	case "VIP":
		return "100"
	case "PREMIUM":
		return "700"
	}
	return ""
}
