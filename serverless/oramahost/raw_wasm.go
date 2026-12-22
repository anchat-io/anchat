//go:build wasip1

// Raw WASM host-function imports — the ONLY file that talks to the runtime.
//
// Split out behind `//go:build wasip1` so the ~120 function
// modules that sit on top of this package can be compiled and unit-tested on
// the host. The mirror is raw_host.go; the two MUST keep identical signatures
// or the wasm build breaks while `go test` stays green.
//
// readGuestBuffer lives here too, and that is not incidental. It decodes the
// engine's (ptr<<32 | len) convention by casting the top half straight back to
// an address, which only works because wasm32 pointers fit in 32 bits. On a
// 64-bit host the same packing silently loses the upper half and the read lands
// on a bogus address — so the decoder has to be per-build, not just the imports.

package oramahost

import (
	"time"
	"unsafe"
)

//go:wasmimport orama get_caller_wallet
func rawGetCallerWallet() uint64

//go:wasmimport orama get_caller_jwt_subject
func rawGetCallerJwtSubject() uint64

//go:wasmimport orama get_caller_attestation_verdict
func rawGetCallerAttestationVerdict() uint64

//go:wasmimport orama get_caller_device_id
func rawGetCallerDeviceID() uint64

//go:wasmimport orama get_caller_device_state
func rawGetCallerDeviceState() uint64

//go:wasmimport orama approve_device
func rawApproveDevice(subPtr *byte, subLen uint32, devPtr *byte, devLen uint32) uint32

//go:wasmimport orama deny_device
func rawDenyDevice(subPtr *byte, subLen uint32, devPtr *byte, devLen uint32) uint32

//go:wasmimport orama revoke_device
func rawRevokeDevice(subPtr *byte, subLen uint32, devPtr *byte, devLen uint32, evPtr *byte, evLen uint32) uint32

//go:wasmimport orama get_caller_capability
func rawGetCallerCapability() uint64

//go:wasmimport orama capability_mint
func rawCapabilityMint(resPtr *byte, resLen uint32, ttlSeconds int64) uint64

//go:wasmimport orama get_request_id
func rawGetRequestID() uint64

//go:wasmimport orama get_env
func rawGetEnv(keyPtr *byte, keyLen uint32) uint64

//go:wasmimport orama get_secret
func rawGetSecret(namePtr *byte, nameLen uint32) uint64

//go:wasmimport orama db_query
func rawDBQuery(queryPtr *byte, queryLen uint32, argsPtr *byte, argsLen uint32) uint64

//go:wasmimport orama db_execute
func rawDBExecute(queryPtr *byte, queryLen uint32, argsPtr *byte, argsLen uint32) uint32

//go:wasmimport orama db_execute_v2
func rawDBExecuteV2(queryPtr *byte, queryLen uint32, argsPtr *byte, argsLen uint32) uint64

//go:wasmimport orama db_query_v2
func rawDBQueryV2(queryPtr *byte, queryLen uint32, argsPtr *byte, argsLen uint32) uint64

//go:wasmimport orama cache_get
func rawCacheGet(keyPtr *byte, keyLen uint32) uint64

//go:wasmimport orama cache_set
func rawCacheSet(keyPtr *byte, keyLen uint32, valuePtr *byte, valueLen uint32, ttlSeconds uint64)

//go:wasmimport orama cache_incr
func rawCacheIncr(keyPtr *byte, keyLen uint32) uint64

//go:wasmimport orama cache_incr_by
func rawCacheIncrBy(keyPtr *byte, keyLen uint32, delta uint64) uint64

//go:wasmimport orama http_fetch
func rawHTTPFetch(methodPtr *byte, methodLen uint32, urlPtr *byte, urlLen uint32, headersPtr *byte, headersLen uint32, bodyPtr *byte, bodyLen uint32) uint64

//go:wasmimport orama anyone_fetch
func rawAnyoneFetch(methodPtr *byte, methodLen uint32, urlPtr *byte, urlLen uint32, headersPtr *byte, headersLen uint32, bodyPtr *byte, bodyLen uint32) uint64

//go:wasmimport orama set_http_response
func rawSetHTTPResponse(status uint32, headersPtr *byte, headersLen uint32, bodyPtr *byte, bodyLen uint32) uint32

//go:wasmimport orama pubsub_publish
func rawPubSubPublish(topicPtr *byte, topicLen uint32, dataPtr *byte, dataLen uint32) uint32

//go:wasmimport orama pubsub_publish_batch
func rawPubSubPublishBatch(msgsPtr *byte, msgsLen uint32) uint32

//go:wasmimport orama function_invoke
func rawFunctionInvoke(namePtr *byte, nameLen uint32, payloadPtr *byte, payloadLen uint32) uint64

//go:wasmimport orama function_invoke_async
func rawFunctionInvokeAsync(namePtr *byte, nameLen uint32, payloadPtr *byte, payloadLen uint32) uint32

//go:wasmimport orama function_invoke_last_error
func rawFunctionInvokeLastError() uint64

//go:wasmimport orama turn_credentials
func rawTurnCredentials() uint64

//go:wasmimport orama webrtc_admit_with_mutes
func rawWebRTCAdmitWithMutes(roomPtr *byte, roomLen uint32, userPtr *byte, userLen uint32, devPtr *byte, devLen uint32, ttlSeconds int64, muted, videoMuted uint32) uint64

//go:wasmimport orama webrtc_kick
func rawWebRTCKick(roomPtr *byte, roomLen uint32, userPtr *byte, userLen uint32) uint32

//go:wasmimport orama webrtc_mute
func rawWebRTCMute(roomPtr *byte, roomLen uint32, userPtr *byte, userLen uint32, muted uint32) uint32

//go:wasmimport orama webrtc_kick_device
func rawWebRTCKickDevice(roomPtr *byte, roomLen uint32, userPtr *byte, userLen uint32, devPtr *byte, devLen uint32) uint32

//go:wasmimport orama webrtc_mute_video
func rawWebRTCMuteVideo(roomPtr *byte, roomLen uint32, userPtr *byte, userLen uint32, muted uint32) uint32

//go:wasmimport orama get_ws_client_id
func rawGetWSClientID() uint64

//go:wasmimport orama ws_send
func rawWSSend(cidPtr *byte, cidLen uint32, dataPtr *byte, dataLen uint32) uint32

//go:wasmimport orama ws_broadcast
func rawWSBroadcast(topicPtr *byte, topicLen uint32, dataPtr *byte, dataLen uint32) uint32

//go:wasmimport orama ws_pubsub_bridge
func rawWSPubSubBridge(cidPtr *byte, cidLen uint32, topicPtr *byte, topicLen uint32) uint32

//go:wasmimport orama ws_pubsub_unbridge
func rawWSPubSubUnbridge(cidPtr *byte, cidLen uint32, topicPtr *byte, topicLen uint32) uint32

//go:wasmimport orama log_info
func rawLogInfo(ptr *byte, size uint32)

//go:wasmimport orama log_error
func rawLogError(ptr *byte, size uint32)

//go:wasmimport orama db_transaction
func rawDBTransaction(opsPtr *byte, opsLen uint32) uint64

//go:wasmimport orama exec_and_publish
func rawExecAndPublish(opsPtr *byte, opsLen uint32, topicPtr *byte, topicLen uint32, dataPtr *byte, dataLen uint32) uint64

//go:wasmimport orama db_query_batch
func rawDBQueryBatch(opsPtr *byte, opsLen uint32) uint64

//go:wasmimport orama ephemeral_state_set
func rawEphemeralStateSet(
	topicPtr *byte, topicLen uint32,
	keyPtr *byte, keyLen uint32,
	payloadPtr *byte, payloadLen uint32,
	ttlMs int64,
) uint32

//go:wasmimport orama ephemeral_state_clear
func rawEphemeralStateClear(
	topicPtr *byte, topicLen uint32,
	keyPtr *byte, keyLen uint32,
) uint32

//go:wasmimport orama ephemeral_state_list
func rawEphemeralStateList(topicPtr *byte, topicLen uint32) uint64

// readGuestBuffer reconstructs a Go string from a packed (ptr,len) uint64
// returned by host functions. The encoding is (ptr<<32 | len) — matches
// engine.go's WriteToGuest convention.
func readGuestBuffer(packed uint64) string {
	if packed == 0 {
		return ""
	}
	ptr := uint32(packed >> 32)
	length := uint32(packed)
	if length == 0 {
		return ""
	}
	// The host wrote into our linear memory. Reconstruct the slice via unsafe.
	return unsafe.String((*byte)(unsafe.Pointer(uintptr(ptr))), length)
}

// hostNowMillis — the runtime's wall clock (wazero WithSysWalltime, orama
// 0.122.34; the frozen-clock bug is behind it).
func hostNowMillis() int64 { return time.Now().UnixMilli() }

// =============================================================================
// Push to a topic (pushtopic.go)
// =============================================================================

//go:wasmimport orama push_send_topic
func rawPushSendTopic(topicPtr *byte, topicLen uint32, msgPtr *byte, msgLen uint32) uint64

// =============================================================================
// Stored files (storedfile.go; Orama host
// functions asked for with them: not on a gateway before that Orama release)
// =============================================================================

//go:wasmimport orama storage_fetch_cap_mint_file
func rawStorageFetchCapMintFile(idPtr *byte, idLen uint32, count int32, lifetimePtr *byte, lifetimeLen uint32) uint64

//go:wasmimport orama storage_file_stat
func rawStorageFileStat(idPtr *byte, idLen uint32) uint64

//go:wasmimport orama storage_file_delete
func rawStorageFileDelete(idPtr *byte, idLen uint32) uint64

//go:wasmimport orama storage_file_delete_immediate
func rawStorageFileDeleteImmediate(idPtr *byte, idLen uint32) uint64

// storage_file_delete_many: a JSON array of up to 50 file ids and the immediate flag
// (1 or 0); one call on the invocation's budget, one result a file in the ids' order.
//
//go:wasmimport orama storage_file_delete_many
func rawStorageFileDeleteMany(idsPtr *byte, idsLen uint32, immediate uint32) uint64

//go:wasmimport orama storage_delete
func rawStorageDelete(cidPtr *byte, cidLen uint32) uint64

//go:wasmimport orama storage_delete_immediate
func rawStorageDeleteImmediate(cidPtr *byte, cidLen uint32) uint64

// =============================================================================
// Concealed capabilities (groupcalls.go)
// =============================================================================

//go:wasmimport orama capability_mint_concealed
func rawCapabilityMintConcealed(resPtr *byte, resLen uint32, ttlSeconds int64) uint64

// =============================================================================
// Stored object size (storagestat.go)
// =============================================================================

//go:wasmimport orama storage_stat
func rawStorageStat(cidPtr *byte, cidLen uint32) uint64
