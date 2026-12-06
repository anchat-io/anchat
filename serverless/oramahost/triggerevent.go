package oramahost

import (
	"encoding/json"
	"sort"
	"strings"
)

// THE ONE READER OF A PUBSUB TRIGGER'S DELIVERY.
//
// The gateway hands a function subscribed to a topic
//
//	{"topic": "<topic>", "data": <exactly what was published>}
//
// and every push-trigger publisher publishes WrapEvent(topic, {...}) — so what
// the handler receives is
//
//	{"topic":"T","data":{"kind":"event","topic":"T","data":{ …the wake… }}}
//
// Each push handler used to carry its own parseWake with its own tolerance;
// prekey-low-push-handler's unwrapped one layer, read the wrap as a wake with no
// type and logged "could not parse wake payload" on every delivery, so no
// silent wake was ever pushed (devnet logs). A reader that accepts
// several shapes cannot say which one the gateway sends, and a test written
// from the wrong one passes: so this accepts exactly the delivered shape and
// names what it refused.

// TriggerRefusal says why a delivery was not the shape. Name is one of a fixed
// set; Shape is the KEY NAMES of the outer object and of its data, never a
// value (a wake carries ids and the log is not for them).
type TriggerRefusal struct {
	Name  string
	Shape string
}

// String is the log line's tail: the refusal's name and the shape it saw.
func (r *TriggerRefusal) String() string {
	return "refused=" + r.Name + " shape=" + r.Shape
}

// The refusals, one name each.
const (
	TriggerNotAnObject   = "not_a_json_object"
	TriggerNoTopic       = "no_outer_topic"
	TriggerNoData        = "no_outer_data"
	TriggerNotAnEvent    = "data_is_not_an_event_wrap"
	TriggerTopicMismatch = "inner_topic_differs_from_outer"
	TriggerNoWake        = "event_has_no_data"
)

// TriggerEventData reads a trigger delivery and returns the topic it was
// delivered for and the wake inside the event wrap (`data.data`). A delivery of
// any other shape (a bare wake, a single wrap, a wrap for another topic, a kind
// that is not "event") is refused with the reason; the caller logs it and acks
// the skip.
func TriggerEventData(raw []byte) (string, json.RawMessage, *TriggerRefusal) {
	var outer map[string]json.RawMessage
	if err := json.Unmarshal(raw, &outer); err != nil || outer == nil {
		return "", nil, &TriggerRefusal{Name: TriggerNotAnObject, Shape: "not an object"}
	}
	refuse := func(name string, inner map[string]json.RawMessage) (string, json.RawMessage, *TriggerRefusal) {
		return "", nil, &TriggerRefusal{Name: name, Shape: "outer{" + keyNames(outer) + "} data{" + keyNames(inner) + "}"}
	}
	var topic string
	if err := json.Unmarshal(outer["topic"], &topic); err != nil || topic == "" {
		return refuse(TriggerNoTopic, nil)
	}
	if !isJSONObject(outer["data"]) {
		return refuse(TriggerNoData, nil)
	}
	var wrap map[string]json.RawMessage
	if err := json.Unmarshal(outer["data"], &wrap); err != nil {
		return refuse(TriggerNoData, nil)
	}
	var kind string
	if json.Unmarshal(wrap["kind"], &kind) != nil || kind != "event" {
		return refuse(TriggerNotAnEvent, wrap)
	}
	var innerTopic string
	if json.Unmarshal(wrap["topic"], &innerTopic) != nil || innerTopic != topic {
		return refuse(TriggerTopicMismatch, wrap)
	}
	if !isJSONObject(wrap["data"]) {
		return refuse(TriggerNoWake, wrap)
	}
	return topic, wrap["data"], nil
}

func isJSONObject(raw json.RawMessage) bool {
	for _, c := range raw {
		if c == ' ' || c == '\n' || c == '\t' || c == '\r' {
			continue
		}
		return c == '{'
	}
	return false
}

func keyNames(m map[string]json.RawMessage) string {
	names := make([]string, 0, len(m))
	for k := range m {
		names = append(names, k)
	}
	sort.Strings(names)
	return strings.Join(names, ",")
}
