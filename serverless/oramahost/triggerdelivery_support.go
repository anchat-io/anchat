//go:build !wasip1

package oramahost

import "encoding/json"

// GatewayDelivery is what the gateway hands a function subscribed to `topic`
// when `published` was published to it: {"topic", "data": <published>}. The
// push handlers' tests build their input with it from the real publisher's
// bytes (WrapEvent), so a test cannot be written from a shape the gateway does
// not send.
func GatewayDelivery(topic string, published []byte) string {
	out, _ := json.Marshal(map[string]json.RawMessage{
		"topic": json.RawMessage(mustJSON(topic)),
		"data":  json.RawMessage(published),
	})
	return string(out)
}

func mustJSON(v interface{}) []byte {
	out, _ := json.Marshal(v)
	return out
}
