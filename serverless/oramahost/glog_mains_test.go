//go:build !wasip1

package oramahost

// The functions' mains as the tests run them: the request read from stdin,
// then the handler (each function's function.go does the same).

func glogRead[T any](h func(T)) {
	var req T
	if !ReadStdin(&req) {
		AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	h(req)
}

func glogRunAppend(p GlogPrimitives) { glogRead(func(r GlogAppendRequest) { GlogAppend(p, r) }) }
func glogRunCreate(p GlogPrimitives) { glogRead(func(r GlogCreateRequest) { GlogCreate(p, r) }) }
func glogRunRead(p GlogPrimitives)   { glogRead(func(r GlogReadRequest) { GlogRead(p, r) }) }
func glogRunSlotIndex(p GlogPrimitives) {
	glogRead(func(r GlogSlotIndexRequest) { GlogSlotIndex(p, r) })
}
func glogRunSlotGet(p GlogPrimitives)  { glogRead(func(r GlogSlotGetRequest) { GlogSlotGet(p, r) }) }
func glogRunSlotPut(p GlogPrimitives)  { glogRead(func(r GlogSlotPutRequest) { GlogSlotPut(p, r) }) }
func glogRunBoxPut(p GlogPrimitives)   { glogRead(func(r GlogBoxPutRequest) { GlogBoxPut(p, r) }) }
func glogRunBoxIndex(p GlogPrimitives) { glogRead(func(r GlogBoxIndexRequest) { GlogBoxIndex(p, r) }) }
func glogRunBoxGet(p GlogPrimitives)   { glogRead(func(r GlogBoxGetRequest) { GlogBoxGet(p, r) }) }
func glogRunIndexGet()                 { glogRead(func(r GlogIndexGetRequest) { GlogIndexGet(r) }) }
func glogRunIndexPrune()               { glogRead(func(r GlogIndexPruneRequest) { GlogIndexPrune(r) }) }
