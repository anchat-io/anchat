//go:build !wasip1

package oramahost

import (
	"strings"
	"testing"
)

// The bytes the gateway delivers: the real WrapEvent, wrapped as the gateway does.
func deliveredWake() (string, []byte) {
	published := WrapEvent(PrekeysLowTopic, map[string]interface{}{
		"topic": PrekeysLowTopic, "seq": 0, "type": PrekeysLowEvent,
		"ids": map[string]string{"user_id": "u-secret", "device_id": "d1"},
	})
	return GatewayDelivery(PrekeysLowTopic, published), published
}

func TestTriggerEventData_readsTheDeliveredShape(t *testing.T) {
	delivery, _ := deliveredWake()
	topic, data, ref := TriggerEventData([]byte(delivery))
	if ref != nil {
		t.Fatalf("the delivered shape is refused: %s", ref)
	}
	if topic != PrekeysLowTopic {
		t.Fatalf("topic %q", topic)
	}
	if !strings.Contains(string(data), `"type":"`+PrekeysLowEvent+`"`) || !strings.Contains(string(data), `"user_id":"u-secret"`) {
		t.Fatalf("the wake is not what was published: %s", data)
	}
}

func TestTriggerEventData_refusesEveryOtherShape(t *testing.T) {
	delivery, published := deliveredWake()
	wake := `{"topic":"prekeys:low","seq":0,"type":"prekeys.low","ids":{"user_id":"u-secret"}}`
	cases := []struct {
		name, in, refusal string
	}{
		{"single wrap (the publish, undelivered)", string(published), TriggerNotAnEvent},
		{"bare wake", wake, TriggerNoData},
		{"not json", `nope`, TriggerNotAnObject},
		{"json null", `null`, TriggerNotAnObject},
		{"outer without topic", `{"data":` + string(published) + `}`, TriggerNoTopic},
		{"outer without data", `{"topic":"prekeys:low"}`, TriggerNoData},
		{"data is a string", `{"topic":"prekeys:low","data":"x"}`, TriggerNoData},
		{"data is a wake, not a wrap", `{"topic":"prekeys:low","data":` + wake + `}`, TriggerNotAnEvent},
		{"kind is not event", strings.Replace(delivery, `"kind":"event"`, `"kind":"wake"`, 1), TriggerNotAnEvent},
		{"inner topic differs", strings.Replace(delivery, `"topic":"prekeys:low","data":{"ids"`, `"topic":"messages:new","data":{"ids"`, 1), TriggerTopicMismatch},
		{"wrap without data", `{"topic":"prekeys:low","data":{"kind":"event","topic":"prekeys:low"}}`, TriggerNoWake},
		{"wrap data not an object", `{"topic":"prekeys:low","data":{"kind":"event","topic":"prekeys:low","data":"x"}}`, TriggerNoWake},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, _, ref := TriggerEventData([]byte(c.in))
			if ref == nil {
				t.Fatalf("accepted")
			}
			if ref.Name != c.refusal {
				t.Fatalf("refusal %q, want %q (%s)", ref.Name, c.refusal, ref)
			}
			if strings.Contains(ref.String(), "u-secret") {
				t.Fatalf("the refusal carries content: %s", ref)
			}
		})
	}
}

func TestTriggerEventData_topicMismatchIsRefusedBothWays(t *testing.T) {
	published := WrapEvent("messages:new", map[string]interface{}{"type": "message.new"})
	if _, _, ref := TriggerEventData([]byte(GatewayDelivery("prekeys:low", published))); ref == nil || ref.Name != TriggerTopicMismatch {
		t.Fatalf("a message wake delivered for prekeys:low: %v", ref)
	}
}
